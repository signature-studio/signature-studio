//! Decision 0157 (prototype): x86-64 to WebAssembly, directly, over the ss-decode closure.
//!
//! Pipeline: functions and instructions from ss-decode (unchanged) -> blocks (`ir`) -> dominators/loops (`cfg`) -> flag definitions and
//! readers (`flags`) -> a dry lowering that tells which functions are supported -> preserved registers and elidable saves (`pres`) ->
//! parameters/results of every function from interprocedural liveness -> wasm (`lower`, `wasm`).

pub mod audit;
pub mod cfg;
pub mod flagout;
pub mod flagread;
pub mod flags;
pub mod fx;
pub mod hooks;
pub mod imports_table;
pub mod ir;
pub mod link_exports;
pub mod locshare;
pub mod lower;
pub mod pres;
pub mod rcgen;
pub mod wasm;
pub mod xabi;

use fx::*;
use ir::Fun;
use lower::{Ctx, LowerStats, Opts, Sig};
use ss_decode::Text;
use ss_pe::{Pe, UnwindOp};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use wasm::{Body, Code, FuncType, Module, Ty};

#[derive(Clone)]
pub struct Config {
    /// Adapters with the universal signature (16 registers in, 16 out) for these functions (None = none, Some(empty) = all closed ones). Test entry.
    pub export: Option<HashSet<u64>>,
    /// Compile only these functions and what they call (None = all). Test entry.
    pub roots: Option<HashSet<u64>>,
    /// The thread environment block (GS-relative accesses read the TEB at the address of the C part's `ss_teb`, the imported global `c.ss_teb`); false = functions that use GS are not compiled.
    pub teb: bool,
    /// Emit the `name` section (f_<va>, imp_<name>, t_<va>). Used by the tests that read the module back.
    pub names: bool,
    /// Export every compiled function as f_<va> (keeps wasm-opt from removing them). Used by the tests that call the functions.
    pub export_funcs: bool,
    /// Test option: give an indirect-call adapter to every function that preserves the callee-saved registers, feeding 0 for the registers it reads
    /// beyond rcx/rdx/r8/r9 (normally such a function is not an indirect-call target and the call traps).
    pub adapt_all: bool,
    /// Census of unsupported instructions (counted per instruction in `Report::unsupported`). Test entry (the census tool).
    pub census: bool,
    /// Hybrid mode (decision 0157): the functions that this backend cannot lower are left to the C path, which keeps the registers in the
    /// array R[] at this address; calls into it go through R[] and the import `c.f_<va>`, and every compiled function is exported as `f_<va>` (void,
    /// registers in R[]) for the C path to call.
    pub hybrid_r: Option<u32>,
    /// Hybrid mode: compile only these functions (the others stay on the C path).
    pub hybrid_only: Option<HashSet<u64>>,
    /// Hybrid mode with the C runtime (decision 0164, OTT pilot): import name -> the symbol of the C function (`ss_imp_<name>`, or `__wrap_ss_imp_<name>` where the harness wraps it) for every import that exists. Imports of the compiled functions become
    /// stubs that call them through R[]; indirect calls call `ss_hyb_dispatch` of the C path (no adapters, no table); a function with another import is left to the C path.
    pub c_imports: Option<HashMap<String, String>>,
    /// The memory import (module, name); default env.memory. The C module of the pilot defines its memory: `c.memory`.
    pub mem_import: Option<(String, String)>,
    /// decision 0234 (`--tls-ctx`; required by `hybrid_r` and requires it: the hybrid with the C runtime has one form; the imported memory is declared shared with a maximum of 65536 pages (4 GiB, the maximum of the C part's link, #1382), as the C part's is): the C path's R[], FL and X[] are the first 0x300 bytes of the C part's thread-local block `ss_ctx`.
    /// The block is addressed from the base `global.get <the imported c.__tls_base>` + `global.get <the imported c.ss_ctx>` (its TLS offset); R at `hybrid_r`, X at `hybrid_x` = `hybrid_r` + 0x200.
    pub tls_ctx: bool,
    /// Hybrid mode: address of the XMM file X[] of the C path; XMM registers cross function boundaries through it (see `xabi`).
    pub hybrid_x: Option<u32>,
    /// Hybrid mode: addresses of the C path's `ss_mxcsr` and of the scratch buffer `ss_hyb_buf` (3 x 16 bytes); the MXCSR window rule reads the C path's MXCSR and
    /// the slow path is the C path's own function (`c.ss_hyb_mx`).
    pub hybrid_mx: Option<(u32, u32)>,
    /// Hybrid (decision 0179): address of the C runtime's `ss_progress_count`. A resolved jmp that was demoted to the run-time lookup (the target is an opaque function that has to be reached through `ss_hyb_dispatch`) takes the
    /// count back by one before the dispatch, because the C path jumps to such a target without counting an indirect call of the guest (the count is the progress meter of the cooperative threads, 82-line identity).
    pub hybrid_progress: Option<u32>,
    /// Decision 0285 (`--hybrid-dispatch LIMIT LANDING`; needs `tls_ctx`, `hybrid_progress` and `hybrid_x`): the offsets in `ss_ctx` of the C runtime's `ss_progress_limit` (u64) and `ss_landing_top` (a 32-bit pointer); the address of `ss_dispatch_hook` (a 32-bit function pointer) is the imported global `c.ss_dispatch_hook`.
    /// With them an indirect call of a direct function to a direct function that fits the uniform indirect signature (rsp, rcx, rdx, r8, r9, rax -> rax; see `indirect_fit_why`) goes through a table of adapters instead of `c.ss_hyb_dispatch`; a call that is
    /// not in the table, or made while a landing or the census hook is set, takes the path of `ss_hyb_dispatch` as before. The offsets are the data the C path's `ss_dispatch` reads; they are baked in like `hybrid_progress`.
    pub hybrid_dispatch: Option<(u32, u32)>,
    /// Decision 0185: a function whose dry-run wasm body exceeds one of these limits (bytes of code, locals, bytes x locals) stays on the C path. Parameters (numbers), not switches: the cost limit bounds the memory of ss-wasmgen on the large hybrid lists (13 GB without it).
    pub max_fn_bytes: u64,
    pub max_fn_locals: u64,
    pub max_fn_cost: u64,
    /// Separate-module pure-WASM dispatch: export one `xmod_call(va: i32, count_progress: i32) -> i32` function instead of individual `f_<va>` exports.
    pub xmod_dispatch: bool,
    /// Custom O(1) pure-WASM dispatch export name (e.g. `direct_call_fle` or `xmod_call`), `(va: i32, mode: i32) -> i32` (mode 0=call, 1=call+progress, 2=query-only).
    pub dispatch_export: Option<String>,
    /// Export name for SEH-guarded function body dispatch table (`(va: i32) -> i32`), e.g. `direct_seh_body_fle`.
    pub seh_export: Option<String>,
    /// Replace `c.f_<va>` imports for uncompiled functions with `c.ss_interp_call(va)` (zero C-lifted code).
    pub interp_fallback: bool,
    /// Swapped function entries (`va -> suffix` of `c.ss_swap_<suffix>`): body is not decoded, stub calls host swap directly.
    pub swap_entries: Vec<(u64, String)>,
    /// HLE entries (`va -> suffix` of `c.ss_hle_<suffix>`): entry wrapper checks host HLE first, falls back to compiled/interp body if 0.
    pub hle_entries: Vec<(u64, String)>,
    /// Inline hook points (`va -> orig5` bytes): entry wrapper calls `c.ss_hook_target(va, orig5)` and tail-dispatches if non-zero.
    pub hook_points: Vec<(u64, u64)>,
    /// Generic hook candidates (issue #3365, `hooks::generic_hook_candidates` with `guard_mode`): `va -> orig5` of the `.pdata` function starts that this module
    /// generates. Each one is an entry of its own and gets the entry guard of `hook_points`. They force nothing (no keep-stack, no external ABI, no C entry).
    /// A candidate that `prune_vas` names gets its prune stub with the guard even when no kept code reaches it (Issue #3428).
    pub hook_candidates: Vec<(u64, u64)>,
    /// Call-site memory overrides (`va -> SiteOverride`): emits `c.ss_site_store32(...)` immediately before the instruction.
    pub site_overrides: Vec<hooks::SiteOverride>,
    /// Pruned function entries (`--prune-list` non-`U` rows): body not decoded, stub calls `c.ss_prune_stop(va); unreachable`.
    pub prune_vas: BTreeSet<u64>,
    /// Prune-list `U` rows: table jumps kept unresolved.
    pub prune_unresolved: BTreeSet<u64>,
}

/// Decision 0185, 0243: the cost limit (bytes of code x locals) of the lists of the hybrid. The lists of the shipped hybrid were made with 30,000,000 and 50,000,000 is the limit of the 3,879-function list: all of its functions are below it. Decision 0264 (mt3z): 75,000,000. With the flag-definition locals shared (locshare.rs) the Liftoff memory of a large function no longer follows bytes x locals (Blend2D f_4776f60, 1.27 MB: 954 MB with 892 locals, 44 MB with 48; node, eager Liftoff compile), so the product is no longer the quantity the 50,000,000 was chosen against; the functions between 50 and 75 million after the sharing are f_4776f60 (60.4 million) and five dsp functions (68-71 million) that no run executes.
pub const MAX_FN_COST: u64 = 75_000_000;

impl Config {
    /// The hook configuration of this module (`hooks::GuardMode`): the generic hook candidates are made with it (Issue #3365).
    pub fn guard_mode(&self) -> hooks::GuardMode<'_> {
        hooks::GuardMode {
            hybrid: self.hybrid_r.is_some() && self.c_imports.is_some(),
            interp_fallback: self.interp_fallback,
            hybrid_only: self.hybrid_only.as_ref(),
        }
    }
}

impl Default for Config {
    fn default() -> Self {
        Config {
            export: None,
            roots: None,
            teb: false,
            names: false,
            export_funcs: false,
            adapt_all: false,
            census: false,
            hybrid_r: None,
            hybrid_only: None,
            c_imports: None,
            mem_import: None,
            tls_ctx: false,
            hybrid_x: None,
            hybrid_mx: None,
            hybrid_progress: None,
            hybrid_dispatch: None,
            max_fn_bytes: u64::MAX,
            max_fn_locals: u64::MAX,
            max_fn_cost: MAX_FN_COST,
            xmod_dispatch: false,
            dispatch_export: None,
            seh_export: None,
            interp_fallback: false,
            swap_entries: Vec::new(),
            hle_entries: Vec::new(),
            hook_points: Vec::new(),
            hook_candidates: Vec::new(),
            site_overrides: Vec::new(),
            prune_vas: BTreeSet::new(),
            prune_unresolved: BTreeSet::new(),
        }
    }
}

#[derive(Default, Debug)]
pub struct FnRow {
    pub va: u64,
    pub insns: usize,
    pub native_bytes: usize,
    pub status: String,
    pub wasm_bytes: usize,
    pub sig_in: u16,
    pub sig_out: u16,
    pub elided: u16,
    /// census: every distinct reason the function itself is not supported (empty = supported by itself; `calls a function that is not supported` is not one)
    pub direct: Vec<String>,
    /// census: entries this function calls directly or tail-jumps to
    pub callees: Vec<u64>,
    /// decision 0285 (phase 1, diagnostic only; hybrid mode): whether the function would fit the uniform indirect-call signature (rsp, rcx, rdx, r8, r9, rax -> rax):
    /// `fit`, or `nofit: <reasons>`. Empty outside hybrid mode and for functions that are not lowered.
    pub indirect: String,
}

#[derive(Default)]
pub struct Report {
    pub entries: usize,
    pub rows: Vec<FnRow>,
    /// indirect jmps that ss-decode resolved to an opaque function's entry (looked up at run time again)
    pub demoted_resolved_jumps: usize,
    /// the functions that have such a jump (they call the opaque function through the lookup of the slot, which counts as an indirect call of the guest; the C path jumps to it without counting)
    pub demoted_fns: Vec<u64>,
    pub stats: LowerStats,
    pub reasons: BTreeMap<String, (usize, usize)>,
    pub irreducible: usize,
    pub module_bytes: usize,
    pub code_bytes: usize,
    pub adapter_bytes: usize,
    pub sig_iterations: usize,
    pub pres_iterations: usize,
    pub nonconforming: usize,
    pub nonconf_reasons: BTreeMap<String, usize>,
    pub indirect_violations: usize,
    pub imports: usize,
    pub unbalanced: usize,
    pub noreturn: usize,
    /// census: unsupported instruction (reason) -> occurrences, in functions that passed the flag analysis
    pub unsupported: BTreeMap<String, usize>,
    pub indirect_adapters: usize,
    pub test_adapter_bytes: usize,
    /// decision 0285 (phase 1, diagnostic only; hybrid mode): the lowered functions that fit / do not fit the uniform indirect-call signature, the code bytes the standalone adapters of the fitting ones would take, and the reasons of the others
    pub indirect_fit: usize,
    pub indirect_nofit: usize,
    pub indirect_fit_adapter_bytes: usize,
    /// decision 0285: size of the table of adapters (slots), the buckets (slots that hold more than one function) and the largest bucket
    pub typed_slots: usize,
    pub typed_buckets: usize,
    pub typed_max_bucket: usize,
    pub indirect_nofit_reasons: BTreeMap<String, usize>,
    /// hybrid mode: functions left to the C path
    pub ext: usize,
    pub wrapper_bytes: usize,
    /// root reason -> (functions with it, functions that call them transitively counted per root [overlaps], instructions of those)
    pub blocked: BTreeMap<String, (usize, usize, usize)>,
}

pub struct Compiled {
    pub wasm: Vec<u8>,
    pub report: Report,
    pub fidx: BTreeMap<u64, u32>,
    /// The hook candidates (`Config::hook_candidates`) whose entry carries the entry guard in this module (issue #3365). The others are left out, without an error.
    pub guarded_hook_candidates: Vec<u64>,
}

struct F {
    fun: Fun,
    cfg: Option<cfg::Cfg>,
    fl: Option<flags::FlagInfo>,
    err: Option<String>,
    callees: Vec<u64>,
    closed: bool,
    direct: Vec<String>,
    /// hybrid mode: nothing is known about the function (undecodable, or RSP is not balanced at a return): calls to it are not compiled
    opaque: bool,
}

/// Direct callees and tail-jump targets of a function (census graph).
fn call_targets(fun: &Fun) -> Vec<u64> {
    let mut v: BTreeSet<u64> = BTreeSet::new();
    for b in &fun.blocks {
        if let ir::Term::Tail(g) = b.term {
            v.insert(g);
        }
        for &va in &b.insns {
            let i = fun.insn(va);
            if i.mnemonic() == iced_x86::Mnemonic::Call && ir::is_near(i) {
                v.insert(i.near_branch_target());
            }
        }
    }
    v.into_iter().collect()
}

// Hybrid with the C runtime: an indirect call may be a call of a guard thunk (`call [__guard_dispatch_icall_fptr]` with the target in rax; `jmp rax`), so rax is read by it.
// Thread-local (Issue #1568): compile() sets it on the thread that compiles the module.
thread_local! {
    static INDIRECT_READS_RAX: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

fn first_word(s: &str) -> String {
    // normalise an error message to a reason class
    let mut t: String = s.chars().take(80).collect();
    if let Some(p) = t.find(" @ ") {
        t.truncate(p);
    }
    if let Some(p) = t.find(" at 0x") {
        t.truncate(p);
    }
    if let Some(p) = t.find("0x") {
        t.truncate(p);
    }
    t.trim().to_string()
}

const CALLEE_SAVED: u16 = (1 << 3) | (1 << 5) | (1 << 6) | (1 << 7) | (0xf << 12);
const ARG_REGS: u16 = (1 << 1) | (1 << 2) | (1 << 8) | (1 << 9);
const VOLATILE_NOT_RAX: u16 = ARG_REGS | (1 << 10) | (1 << 11);

struct Solution {
    pres: HashMap<u64, u16>,
    skip: HashMap<u64, HashSet<u64>>,
    elided: HashMap<u64, u16>,
    sigs: HashMap<u64, Sig>,
    /// functions with a value live across an indirect call in a register the callee may clobber
    violations: Vec<(u64, u16)>,
    unbalanced: Vec<u64>,
    noreturn: HashSet<u64>,
    pres_iterations: usize,
    sig_iterations: usize,
}

/// registers an ordinary function may change (rax, rcx, rdx, r8..r11)
const VOLATILE: u16 = (1 << 0) | (1 << 1) | (1 << 2) | (0xf << 8);

/// decision 0252: the signature of a function without a flow graph that a compiled caller calls as a stub (see `abi_helper`): it takes its arguments in rcx, rdx, r8, r9 (and rax), returns the volatile registers and preserves the others
fn nocfg_sig() -> Sig {
    Sig {
        inr: ARG_REGS | (1 << RAX),
        ins: ARG_REGS | (1 << RAX),
        out: VOLATILE,
        rsp: 0,
    }
}

#[allow(clippy::too_many_arguments)]
fn solve(
    funs: &BTreeMap<u64, F>,
    closed: &[u64],
    nocfg: &BTreeSet<u64>,
    effs: &HashMap<u64, HashMap<u64, Eff>>,
    extra_called_from_c: &HashSet<u64>,
    pdata_saved: &HashMap<u64, u16>,
    force_keep_stack: &HashSet<u64>,
    force_abi_ext: &HashSet<u64>,
    seh_entries: &BTreeSet<u64>,
    prune_entries: &BTreeSet<u64>,
    setjmp_landings: &HashSet<u64>,
    conf: &Config,
    fx: &mut Fx,
) -> Solution {
    // functions that never return (every path ends in a trap or in a call that does not return): an error handler. What they read of the
    // registers beyond their arguments (a context capture reads all of them) is not a value that matters, and nothing after the call runs.
    let mut noreturn: HashSet<u64> = closed
        .iter()
        .copied()
        .filter(|k| {
            !funs[k].fun.blocks.iter().any(|b| {
                matches!(
                    b.term,
                    ir::Term::Ret | ir::Term::TailImport(_) | ir::Term::TailIndirect | ir::Term::Unsup(_)
                )
            })
        })
        .collect();
    for &p in prune_entries {
        noreturn.insert(p);
    }
    loop {
        let snapshot = noreturn.clone();
        noreturn.retain(|k| {
            prune_entries.contains(k)
                || funs[k].fun.blocks.iter().all(|b| match b.term {
                    ir::Term::Tail(g) => snapshot.contains(&g),
                    _ => true,
                })
        });
        if noreturn.len() == snapshot.len() {
            break;
        }
    }
    // preserved registers: greatest fixpoint
    let mut pres: HashMap<u64, u16> = closed.iter().map(|&k| (k, ALL_REGS)).collect();
    for &k in nocfg {
        pres.insert(
            k,
            if prune_entries.contains(&k) {
                ALL_REGS
            } else {
                ALL_REGS & !VOLATILE
            },
        );
    }
    // decision 0261: where RSP is after a function returns, relative to its entry value (`pres::PresResult::delta`): Some(0) for the ordinary function, Some(k) for a shared epilogue that is entered by a jmp
    // from the frame of another function (its callers and the functions that jump to it account for k), None: not a constant. Starts at Some(0) for every function and is recomputed until nothing changes (a function that jumps to a shared epilogue whose k is not known yet looks unbalanced in the first rounds).
    let mut rdelta: HashMap<u64, Option<i64>> = closed.iter().map(|&k| (k, Some(0))).collect();
    let mut pres_iterations = 0;
    loop {
        pres_iterations += 1;
        let mut updates: Vec<(u64, u16)> = Vec::new();
        let mut dupdates: Vec<(u64, Option<i64>)> = Vec::new();
        for &k in closed {
            let f = &funs[&k];
            let r = pres::analyze_with_setjmp(
                &f.fun,
                f.cfg.as_ref().unwrap(),
                fx,
                &|g| {
                    if noreturn.contains(&g) {
                        Some(ALL_REGS)
                    } else {
                        pres.get(&g).copied()
                    }
                },
                &|_| 0,
                &|g| rdelta.get(&g).copied().unwrap_or(Some(0)),
                setjmp_landings,
                None,
            );
            let np = r.pres & pres[&k];
            if np != pres[&k] {
                updates.push((k, np));
            }
            if r.delta != rdelta[&k] {
                dupdates.push((k, r.delta));
            }
        }
        let changed = !updates.is_empty() || !dupdates.is_empty();
        for (k, v) in updates {
            pres.insert(k, v);
        }
        for (k, v) in dupdates {
            rdelta.insert(k, v);
        }
        if !changed || pres_iterations > 60 {
            break;
        }
    }
    let mut unbalanced: Vec<u64> = Vec::new();
    for &k in closed {
        let f = &funs[&k];
        let r = pres::analyze_with_setjmp(
            &f.fun,
            f.cfg.as_ref().unwrap(),
            fx,
            &|g| {
                if noreturn.contains(&g) {
                    Some(ALL_REGS)
                } else {
                    pres.get(&g).copied()
                }
            },
            &|_| 0,
            &|g| rdelta.get(&g).copied().unwrap_or(Some(0)),
            setjmp_landings,
            None,
        );
        // the RSP offset must be a constant that all exits agree on (and, once the fixpoint has settled, the same as the one the callers use)
        if r.delta.is_none() || r.delta != rdelta[&k] {
            unbalanced.push(k);
        }
    }
    if !unbalanced.is_empty() {
        return Solution {
            pres,
            skip: HashMap::new(),
            elided: HashMap::new(),
            sigs: HashMap::new(),
            violations: Vec::new(),
            unbalanced,
            noreturn,
            pres_iterations,
            sig_iterations: 0,
        };
    }
    let mut skip: HashMap<u64, HashSet<u64>> = HashMap::new();
    let mut elided: HashMap<u64, u16> = HashMap::new();
    let mut sigs: HashMap<u64, Sig> = closed
        .iter()
        .map(|&k| {
            (
                k,
                Sig {
                    rsp: rdelta[&k].unwrap_or(0),
                    ..Sig::default()
                },
            )
        })
        .collect();
    for &k in nocfg {
        sigs.insert(k, nocfg_sig());
    }
    let ext: u16 = 1 << RAX;
    let exported =
        |k: u64| conf.export.as_ref().is_some_and(|s| s.is_empty() || s.contains(&k)) || conf.hybrid_r.is_some();
    // hybrid: what a caller on the C path reads of the results is unknown: a function that such a caller calls returns every register it changes
    let called_from_c: HashSet<u64> = if conf.hybrid_r.is_some() {
        let mut s: HashSet<u64> = funs
            .values()
            .filter(|f| !f.closed)
            .flat_map(|f| call_targets(&f.fun))
            .collect();
        s.extend(extra_called_from_c.iter().copied());
        s
    } else {
        HashSet::new()
    };
    let mut sig_iterations = 0;
    for _round in 0..8 {
        let mut new_skip: HashMap<u64, HashSet<u64>> = HashMap::new();
        let mut new_el: HashMap<u64, u16> = HashMap::new();
        for &k in closed {
            let f = &funs[&k];
            let mut ev = pres::Events::default();
            let _ = pres::analyze_with_setjmp(
                &f.fun,
                f.cfg.as_ref().unwrap(),
                fx,
                &|g| {
                    if noreturn.contains(&g) {
                        Some(ALL_REGS)
                    } else {
                        pres.get(&g).copied()
                    }
                },
                &|g| {
                    if noreturn.contains(&g) {
                        ARG_REGS
                    } else {
                        sigs.get(&g).map_or(ALL_REGS, |s| s.inr)
                    }
                },
                &|g| rdelta.get(&g).copied().unwrap_or(Some(0)),
                setjmp_landings,
                Some(&mut ev),
            );
            let keep_on_stack = if force_keep_stack.contains(&k) {
                ALL_REGS
            } else {
                pdata_saved.get(&k).copied().unwrap_or(0)
            };
            let (regs, sk) = pres::elision(&ev, pres[&k], keep_on_stack);
            new_skip.insert(k, sk);
            new_el.insert(k, regs);
        }
        let mut inner = 0;
        loop {
            inner += 1;
            let mut demand: HashMap<u64, u16> = HashMap::new();
            let mut new_in: HashMap<u64, (u16, u16)> = HashMap::new();
            for &k in closed {
                let f = &funs[&k];
                let (li, ls, calls, _) = liveness(f, &effs[&k], &sigs, &pres, &noreturn, sigs[&k].out, &new_skip[&k]);
                new_in.insert(k, (li & ALL_REGS, ls & ALL_REGS));
                for (g, la) in calls {
                    *demand.entry(g).or_insert(0) |= la;
                }
            }
            let mut changed = false;
            for &k in closed {
                let modm = !pres[&k] & ALL_REGS;
                let want = demand.get(&k).copied().unwrap_or(0) | if exported(k) { ext } else { 0 } | if called_from_c.contains(&k) { ALL_REGS } else { 0 }
                    // decision 0264 (mt3z): a function that leaves RSP above its entry value is a continuation entry of another frame; whoever enters it (a jmp the module does not show, a dispatch) expects the registers it pops
                    | if rdelta[&k] != Some(0) { ALL_REGS } else { 0 };
                let extra_out = if force_abi_ext.contains(&k) || seh_entries.contains(&k) {
                    VOLATILE
                } else {
                    0
                };
                let extra_in = if force_abi_ext.contains(&k) {
                    ARG_REGS | (1 << RAX)
                } else {
                    0
                };
                let out = (modm & want & ALL_REGS) | sigs[&k].out | extra_out;
                // an output that the function does not define on some path is live into it (the return reads it), so no extra term is needed
                let inr = new_in[&k].0 | sigs[&k].inr | extra_in;
                let ins = (new_in[&k].1 | sigs[&k].ins | extra_in) & inr;
                if out != sigs[&k].out || inr != sigs[&k].inr || ins != sigs[&k].ins {
                    sigs.insert(
                        k,
                        Sig {
                            inr,
                            ins,
                            out,
                            ..sigs[&k]
                        },
                    );
                    changed = true;
                }
            }
            if !changed || inner > 80 {
                break;
            }
        }
        sig_iterations += inner;
        let stable = new_skip == skip;
        skip = new_skip;
        elided = new_el;
        if stable {
            break;
        }
    }
    let mut violations = Vec::new();
    for &k in closed {
        let f = &funs[&k];
        let (_, _, _, ind) = liveness(f, &effs[&k], &sigs, &pres, &noreturn, sigs[&k].out, &skip[&k]);
        let bad = ind.iter().fold(0u16, |a, &la| a | (la & VOLATILE_NOT_RAX));
        if bad != 0 {
            violations.push((k, bad));
        }
    }
    Solution {
        pres,
        skip,
        elided,
        sigs,
        violations,
        unbalanced,
        noreturn,
        pres_iterations,
        sig_iterations,
    }
}

/// decision 0252: is `fun` (which has no flow graph) an ordinary function of the Windows x64 convention for its callers? The compiled caller of a stub passes rcx, rdx, r8, r9 and rax and takes the volatile registers
/// back; the other registers stay in its locals (the callee preserves them) and r10 / r11 are not passed. So the function must (1) read, before it writes them, only rsp, rcx, rdx, r8, r9, rax and the callee-saved
/// registers that it pushes (to restore them) and (2) write no callee-saved register that it has not pushed before (in address order; the function is small and straight enough that this is the order of execution
/// where it matters). Anything else (a custom convention: an implicit r10 / r11 / rbx input) stays opaque. The reads of XMM registers are not a condition: the XMM file travels through X[] (xabi).
fn abi_helper(fun: &ir::Fun, fx: &mut Fx) -> bool {
    use iced_x86::Mnemonic as M;
    let ok_in: u16 = ARG_REGS | (1 << RAX);
    let mut written: u16 = 0;
    let mut pushed: u16 = 0;
    for n in fun.nodes.values() {
        let ir::Node::Insn(i) = n else { return false };
        if i.mnemonic() == M::Push && i.op_kind(0) == iced_x86::OpKind::Register {
            if let Some(r) = fx::gpr(i.op_register(0)) {
                if CALLEE_SAVED & (1 << r) != 0 {
                    pushed |= 1 << r;
                    continue;
                }
            }
        }
        let e = fx.eff(i);
        if e.reads & !(ok_in | written) != 0 {
            return false;
        }
        if e.writes & CALLEE_SAVED & !pushed != 0 {
            return false;
        }
        written |= e.writes | e.defs;
    }
    true
}

/// Hybrid mode: a function that calls (or tail-jumps to) an opaque function is not compiled either (it stays on the C path); a call to any other
/// function that stays on the C path is a stub call.
fn propagate_hybrid(funs: &mut BTreeMap<u64, F>, setjmp_landings: &HashSet<u64>) {
    loop {
        let mut changed = false;
        let opaque: HashSet<u64> = funs.iter().filter(|(_, f)| f.opaque).map(|(&k, _)| k).collect();
        let known: HashSet<u64> = funs.keys().copied().collect();
        for f in funs.values_mut() {
            if !f.closed {
                continue;
            }
            // a callee that is not a known function entry cannot be called through a stub either
            let mut bad = f.callees.iter().any(|c| opaque.contains(c) || !known.contains(c));
            for b in &f.fun.blocks {
                if let ir::Term::Tail(g) = b.term {
                    if !setjmp_landings.contains(&g) {
                        bad |= opaque.contains(&g) || !known.contains(&g);
                    }
                }
            }
            if bad {
                f.closed = false;
                f.err = Some("calls a function that is opaque".to_string());
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
}

/// Marks as not closed every function that calls (or tail-jumps to) something that is not closed; with `roots`, also everything the roots
/// do not reach.
fn propagate_closed(funs: &mut BTreeMap<u64, F>, roots: &Option<HashSet<u64>>) {
    loop {
        let mut changed = false;
        let ok: HashSet<u64> = funs.iter().filter(|(_, f)| f.closed).map(|(&k, _)| k).collect();
        for f in funs.values_mut() {
            if !f.closed {
                continue;
            }
            if f.callees.iter().any(|c| !ok.contains(c)) {
                f.closed = false;
                f.err = Some("calls a function that is not supported".to_string());
                changed = true;
                continue;
            }
            for b in &f.fun.blocks {
                if let ir::Term::Tail(g) = b.term {
                    if !ok.contains(&g) {
                        f.closed = false;
                        f.err = Some("tail-jumps to a function that is not supported".to_string());
                        changed = true;
                        break;
                    }
                }
            }
        }
        if !changed {
            break;
        }
    }
    if let Some(roots) = roots {
        let mut keep: HashSet<u64> = HashSet::new();
        let mut work: Vec<u64> = roots
            .iter()
            .copied()
            .filter(|r| funs.get(r).is_some_and(|f| f.closed))
            .collect();
        while let Some(x) = work.pop() {
            if keep.insert(x) {
                work.extend(funs[&x].callees.iter().copied());
                for b in &funs[&x].fun.blocks {
                    if let ir::Term::Tail(g) = b.term {
                        work.push(g);
                    }
                }
            }
        }
        for (k, f) in funs.iter_mut() {
            if f.closed && !keep.contains(k) {
                f.closed = false;
                f.err = Some("not in the selection".to_string());
            }
        }
    }
}

/// decision 0270 (mt3w): what the function at `g` does to the flags when it returns (`flagout::summary`); the summaries of the functions that it calls or jumps to are computed on the way,
/// down to `FLAGOUT_DEPTH` levels and for functions of at most `FLAGOUT_BLOCKS` blocks (the stack-cookie check and the failure handler it jumps to have 6 and 4 blocks)
const FLAGOUT_DEPTH: usize = 4;
const FLAGOUT_BLOCKS: usize = 64;

#[allow(clippy::too_many_arguments)]
fn flag_out_of(
    g: u64,
    depth: usize,
    text: &Text,
    entries: &BTreeSet<u64>,
    a: &ss_decode::Analysis,
    demote: &HashSet<u64>,
    fx: &mut Fx,
    memo: &mut HashMap<u64, flagout::Out>,
    busy: &mut HashSet<u64>,
) -> flagout::Out {
    if let Some(o) = memo.get(&g) {
        return *o;
    }
    if !entries.contains(&g) || depth == 0 || !busy.insert(g) {
        return flagout::Out::Unknown;
    }
    let nodes = ir::traverse(g, text, entries, &a.resolved, &a.jumptabs);
    let gf = ir::build(g, nodes, entries, a, demote);
    let o = if gf.blocks.len() > FLAGOUT_BLOCKS
        || gf.nodes.values().any(|n| matches!(n, ir::Node::Bad))
        || gf.blocks.iter().any(|b| matches!(b.term, ir::Term::Unsup(_)))
    {
        flagout::Out::Unknown
    } else {
        match cfg::analyze(&gf.blocks) {
            Err(_) => flagout::Out::Unknown,
            Ok(gc) => {
                let import_at = |va: u64| {
                    if let Some(ss_decode::Resolved::Import { name }) = a.resolved.get(&va) {
                        Some(name.clone())
                    } else {
                        None
                    }
                };
                let mut callee =
                    |t: u64, fx: &mut Fx| flag_out_of(t, depth - 1, text, entries, a, demote, fx, memo, busy);
                flagout::summary(
                    &gf,
                    &gc,
                    fx,
                    &mut flagout::Env {
                        callee: &mut callee,
                        import_at: &import_at,
                    },
                )
            }
        }
    };
    busy.remove(&g);
    memo.insert(g, o);
    o
}

/// Direct call and tail-jump targets of an unanalysed entry `u` (from `ss_decode::Analysis`) that land in `want`.
fn raw_call_targets_into(
    u: u64,
    a: &ss_decode::Analysis,
    entries: &BTreeSet<u64>,
    want: &BTreeMap<u64, F>,
    out: &mut HashSet<u64>,
) {
    use iced_x86::FlowControl;
    for &va in a.functions.get(&u).into_iter().flatten() {
        let Some(i) = a.insns.get(&va) else { continue };
        let mut add = |t: u64| {
            if want.contains_key(&t) {
                out.insert(t);
            }
        };
        match i.flow_control() {
            FlowControl::Call if ir::is_near(i) => {
                add(i.near_branch_target());
                let next = va + i.len() as u64;
                if next != u && entries.contains(&next) {
                    add(next);
                }
            }
            FlowControl::IndirectCall => {
                if let Some(ss_decode::Resolved::Code { target, .. }) = a.resolved.get(&va) {
                    if entries.contains(target) {
                        add(*target);
                    }
                }
                let next = va + i.len() as u64;
                if next != u && entries.contains(&next) {
                    add(next);
                }
            }
            FlowControl::Next | FlowControl::XbeginXabortXend => {
                let next = va + i.len() as u64;
                if next != u && entries.contains(&next) {
                    add(next);
                }
            }
            FlowControl::UnconditionalBranch if ir::is_near(i) => {
                let t = i.near_branch_target();
                if t != u && entries.contains(&t) {
                    add(t);
                }
            }
            FlowControl::ConditionalBranch if ir::is_near(i) => {
                let t = i.near_branch_target();
                if t != u && entries.contains(&t) {
                    add(t);
                }
                let next = va + i.len() as u64;
                if next != u && entries.contains(&next) {
                    add(next);
                }
            }
            FlowControl::IndirectBranch => {
                if let Some(ss_decode::Resolved::Code { target, .. }) = a.resolved.get(&va) {
                    if *target != u && entries.contains(target) {
                        add(*target);
                    }
                }
                if let Some(tab) = a.jumptabs.get(&va) {
                    for &(_, tv) in &tab.cases {
                        if tv != u && entries.contains(&tv) {
                            add(tv);
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

/// GPR bitmask of non-volatile registers saved on the guest stack according to each PE `.pdata` RUNTIME_FUNCTION's
/// UNWIND_CODEs (`UWOP_PUSH_NONVOL`, `UWOP_SAVE_NONVOL`, `UWOP_SAVE_NONVOL_FAR`), following `UNW_FLAG_CHAININFO` chains.
/// An UNWIND_INFO whose codes do not decode contributes no registers, and the chain is still followed.
/// Keeping these saves materialized ensures `ss_seh.c` (`unwind_one`) always reads valid register values on SEH unwind.
fn pdata_saved_gprs(pe: &Pe<'_>) -> HashMap<u64, u16> {
    let mut map: HashMap<u64, u16> = HashMap::new();
    let Ok(table) = pe.function_table() else { return map };
    for entry in table {
        let mut mask = 0u16;
        let mut cur_rva = entry.function.unwind_rva;
        for _ in 0..64 {
            let Ok(ui) = pe.unwind_info(cur_rva) else { break };
            if let Ok(codes) = pe.unwind_codes(cur_rva) {
                for c in codes {
                    match c.op {
                        UnwindOp::PushNonvol { reg }
                        | UnwindOp::SaveNonvol { reg, .. }
                        | UnwindOp::SaveNonvolFar { reg, .. } => mask |= 1u16 << reg,
                        _ => {}
                    }
                }
            }
            match ui.chained {
                Some(ch) => cur_rva = ch.unwind_rva,
                None => break,
            }
        }
        if mask != 0 {
            let pva = pe.rva_to_va(entry.primary.begin_rva);
            *map.entry(pva).or_insert(0) |= mask;
            let fva = pe.rva_to_va(entry.function.begin_rva);
            *map.entry(fva).or_insert(0) |= mask;
        }
    }
    map
}

/// The except landings of a module, read from its `.pdata` (ss_decode::seh). A separate module (`xmod_dispatch`) has no SEH body route:
/// the C part's `ss_direct_seh_body` covers the direct modules only, so a landing there would run in the interpreter (`ss_seh_run` ->
/// `ss_interp_call`) or stop. Its functions therefore stay on the direct dispatch path.
fn seh_landings_of(pe: &Pe<'_>, conf: &Config) -> Result<ss_decode::seh::SehLandings, String> {
    if conf.xmod_dispatch {
        return Ok(ss_decode::seh::SehLandings::default());
    }
    let seh = ss_decode::seh::landings(pe)?;
    for h in &seh.skipped_handlers {
        eprintln!(
            "warning: handler {h:#x} is neither a Delphi nor an MSVC scope table; its tables give no except landings"
        );
    }
    Ok(seh)
}

pub fn compile(data: &[u8], extra: &[u64], specs: &[ss_decode::Spec], conf: &Config) -> Result<Compiled, String> {
    let pe = Pe::parse(data).map_err(|e| e.to_string())?;
    let text = Text::from_pe(&pe)?;
    let swap_map: HashMap<u64, String> = conf.swap_entries.iter().cloned().collect();
    let swap_set: BTreeSet<u64> = swap_map.keys().copied().collect();
    let hle_map: HashMap<u64, String> = conf.hle_entries.iter().cloned().collect();
    // Issue #3365: a candidate can be guarded only in a hybrid module with C imports (`ss_hook_target` is imported there); elsewhere there is none.
    let candidates: &[(u64, u64)] = if conf.guard_mode().hybrid {
        &conf.hook_candidates
    } else {
        &[]
    };
    let hook_map: HashMap<u64, u64> = conf.hook_points.iter().chain(candidates.iter()).copied().collect();
    let explicit_hooks: BTreeSet<u64> = conf.hook_points.iter().map(|&(v, _)| v).collect();
    let site_ov_map: HashMap<u64, hooks::SiteOverride> =
        conf.site_overrides.iter().map(|s| (s.va, s.clone())).collect();
    let seh_landings = seh_landings_of(&pe, conf)?;
    let seh_entries: BTreeSet<u64> = seh_landings.by_func.keys().copied().collect();
    let mut all_extra: Vec<u64> = extra.to_vec();
    all_extra.extend(seh_entries.iter().copied());
    all_extra.extend(seh_landings.landing_vas());
    all_extra.extend(explicit_hooks.iter().copied());
    // Issue #3365: a generic candidate is an entry of its own, so that the module generates it (and guards it) with or without `--pdata`
    all_extra.extend(candidates.iter().map(|&(v, _)| v));
    all_extra.extend(hle_map.keys().copied());
    let a = if swap_set.is_empty() && conf.prune_vas.is_empty() && conf.prune_unresolved.is_empty() {
        ss_decode::analyze_with_options(&pe, &all_extra, specs, &ss_decode::Options::default())?
    } else {
        ss_decode::analyze_with_prune(
            &pe,
            &all_extra,
            specs,
            &ss_decode::Options::default(),
            &swap_set,
            &conf.prune_vas,
            &conf.prune_unresolved,
        )?
    };
    for &ov_va in site_ov_map.keys() {
        if !a.insns.contains_key(&ov_va) {
            return Err(format!("site override {ov_va:#x} is not an instruction of the closure"));
        }
    }
    let setjmp_landings: HashSet<u64> = if conf.c_imports.is_some() && conf.hybrid_r.is_some() {
        ss_decode::setjmp::landings(&text, &a.insns, &a.resolved)
            .keys()
            .copied()
            .collect()
    } else {
        HashSet::new()
    };
    let mut entries: BTreeSet<u64> = a.functions.keys().copied().collect();
    entries.extend(setjmp_landings.iter().copied());
    let prune_entries: BTreeSet<u64> = conf.prune_vas.intersection(&entries).copied().collect();
    // Issue #3428: ss-decode drops a pruned seed, so a pruned candidate that no kept code reaches is in no `entries`. It still gets a prune stub with its
    // guard, since the table of `ss_hook_register` names it and the guarded candidates must be that table.
    let prune_stubs: BTreeSet<u64> = prune_entries
        .iter()
        .copied()
        .chain(
            candidates
                .iter()
                .map(|&(va, _)| va)
                .filter(|va| conf.prune_vas.contains(va) && !entries.contains(va)),
        )
        .collect();
    let mut rep = Report::default();
    INDIRECT_READS_RAX.with(|x| x.set(conf.c_imports.is_some()));
    xabi::XMEM.with(|x| x.set(conf.hybrid_x.is_some()));
    wasm::NIMPG.with(|c| c.set(0));
    wasm::TLS_LOCAL.with(|c| c.set(u32::MAX));
    wasm::GLOB_CTX.with(|c| c.set(u32::MAX));
    wasm::GLOB_TEB.with(|c| c.set(u32::MAX));
    wasm::GLOB_HOOK.with(|c| c.set(u32::MAX));
    if conf.hybrid_dispatch.is_some() && !conf.tls_ctx {
        return Err("--hybrid-dispatch needs --tls-ctx (its offsets are in ss_ctx)".into());
    }
    match (conf.tls_ctx, conf.hybrid_r) {
        // decision 0234 (mt3, B-prime stage 1): the register page of the C path is thread-local
        (true, Some(rb)) => {
            wasm::TLS_RB.with(|c| c.set(rb));
            wasm::TLS_ON.with(|c| c.set(1));
        }
        (true, None) => return Err("--tls-ctx needs --hybrid-r".into()),
        (false, Some(_)) | (false, None) => wasm::TLS_ON.with(|c| c.set(0)),
    }
    rep.entries = entries.len();
    let mut fx = Fx::new();
    let mut funs: BTreeMap<u64, F> = BTreeMap::new();
    let mk = |e: u64, demote: &HashSet<u64>, fx: &mut Fx, rep: &mut Report| -> F {
        if swap_map.contains_key(&e) {
            return F {
                fun: ir::Fun {
                    entry: e,
                    nodes: BTreeMap::new(),
                    blocks: vec![],
                    demoted: HashSet::new(),
                },
                cfg: None,
                fl: None,
                err: Some("swap entry".into()),
                callees: vec![],
                closed: false,
                direct: vec![],
                opaque: false,
            };
        }
        if prune_entries.contains(&e) {
            return F {
                fun: ir::Fun {
                    entry: e,
                    nodes: BTreeMap::new(),
                    blocks: vec![],
                    demoted: HashSet::new(),
                },
                cfg: None,
                fl: None,
                err: Some("pruned entry".into()),
                callees: vec![],
                closed: false,
                direct: vec![],
                opaque: false,
            };
        }
        let nodes = ir::traverse(e, &text, &entries, &a.resolved, &a.jumptabs);
        let fun = ir::build(e, nodes, &entries, &a, demote);
        let mut err = None;
        let mut cfgo = None;
        let mut flo = None;
        if fun.nodes.values().any(|n| matches!(n, ir::Node::Bad)) {
            err = Some("undecodable or out-of-text instruction".to_string());
        } else if let Some(u) = fun.blocks.iter().find_map(|b| {
            if let ir::Term::Unsup(e) = &b.term {
                Some(e.clone())
            } else {
                None
            }
        }) {
            err = Some(u);
        } else {
            match cfg::analyze(&fun.blocks) {
                Err(e) => err = Some(e),
                Ok(c) => match flags::analyze(&fun, &c, fx).or_else(|e| {
                    // decision 0270 (mt3w): a flag read after a call: the callees that return with known flags (flagout.rs)
                    if !e.contains("Call Opaque") {
                        return Err(e);
                    }
                    let mut memo: HashMap<u64, flagout::Out> = HashMap::new();
                    let mut busy: HashSet<u64> = HashSet::new();
                    for g in call_targets(&fun) {
                        flag_out_of(g, FLAGOUT_DEPTH, &text, &entries, &a, demote, fx, &mut memo, &mut busy);
                    }
                    let known: HashMap<u64, (u8, u8)> = memo
                        .iter()
                        .filter_map(|(g, o)| {
                            if let flagout::Out::Flags(m, v) = o {
                                Some((*g, (*m, *v)))
                            } else {
                                None
                            }
                        })
                        .collect();
                    flags::analyze_with(&fun, &c, fx, &|g| known.get(&g).copied())
                }) {
                    Err(e) => err = Some(e),
                    Ok(f) => {
                        if !c.reducible {
                            rep.irreducible += 1;
                        }
                        flo = Some(f);
                        cfgo = Some(c);
                    }
                },
            }
        }
        let direct: Vec<String> = err.iter().cloned().collect();
        let opaque = cfgo.is_none();
        F {
            fun,
            cfg: cfgo,
            fl: flo,
            err,
            callees: vec![],
            closed: false,
            direct,
            opaque,
        }
    };
    let hybrid = conf.hybrid_r.is_some();
    let prune_hybrid_only = hybrid && !conf.census && conf.hybrid_only.is_some();
    let none: HashSet<u64> = HashSet::new();
    if prune_hybrid_only {
        let only = conf.hybrid_only.as_ref().unwrap();
        let mut work: Vec<u64> = only.iter().copied().filter(|e| entries.contains(e)).collect();
        work.sort_unstable();
        while let Some(e) = work.pop() {
            if funs.contains_key(&e) {
                continue;
            }
            let f = mk(e, &none, &mut fx, &mut rep);
            for g in call_targets(&f.fun) {
                if entries.contains(&g) && !funs.contains_key(&g) {
                    work.push(g);
                }
            }
            funs.insert(e, f);
        }
    } else {
        for &e in &entries {
            let f = mk(e, &none, &mut fx, &mut rep);
            funs.insert(e, f);
        }
    }
    let mut extra_called_from_c: HashSet<u64> = HashSet::new();
    if prune_hybrid_only {
        for &u in &entries {
            if !funs.contains_key(&u) {
                raw_call_targets_into(u, &a, &entries, &funs, &mut extra_called_from_c);
            }
        }
    }
    // A jmp that ss-decode resolved to the entry of a function that this backend cannot analyse (opaque) cannot be a tail call of it; it goes back to the lookup of the slot's value at run time
    // (`TailIndirect`, the C path's dispatch in hybrid mode): the engine's IPP dispatch stubs (`mov rax,[slot]; jmp rax`) are of that kind.
    {
        let opaque: HashSet<u64> = funs.iter().filter(|(_, f)| f.opaque).map(|(&k, _)| k).collect();
        let mut redo: Vec<(u64, HashSet<u64>)> = Vec::new();
        for (&e, f) in &funs {
            let mut d: HashSet<u64> = HashSet::new();
            for b in &f.fun.blocks {
                if let ir::Term::Jmp(t) = b.term {
                    if let (Some(&last), ir::Term::Tail(g)) = (b.insns.last(), &f.fun.blocks[t].term) {
                        if f.fun.insn(last).flow_control() == iced_x86::FlowControl::IndirectBranch
                            && opaque.contains(g)
                        {
                            d.insert(last);
                        }
                    }
                }
            }
            if !d.is_empty() {
                redo.push((e, d));
            }
        }
        rep.demoted_resolved_jumps = redo.iter().map(|(_, d)| d.len()).sum();
        rep.demoted_fns = redo.iter().map(|(e, _)| *e).collect();
        for (e, d) in redo {
            let f = mk(e, &d, &mut fx, &mut rep);
            funs.insert(e, f);
        }
    }
    // Inline tiny pure-leaf live-flag helpers (e.g. Intel IPP internal scale helpers `0x38e4970` that branch on
    // flags set by the caller before `call helper`) directly into their callers' CFG so callers compile natively
    // instead of being rejected by `propagate_hybrid` ("calls a function that is opaque").
    {
        use iced_x86::{Mnemonic as M, OpKind, Register};
        let mut inline_targets: HashMap<u64, ir::Fun> = HashMap::new();
        for (&t, f) in &funs {
            // a hook point (explicit or generic, #3365) keeps its entry: an inlined copy would run without the entry guard
            if hook_map.contains_key(&t)
                || !f
                    .err
                    .as_deref()
                    .is_some_and(|e| e.starts_with("reads a flag that is live into the function"))
            {
                continue;
            }
            if f.fun.nodes.is_empty() || f.fun.nodes.len() > 32 {
                continue;
            }
            let ok_blocks = f.fun.blocks.iter().all(|b| {
                matches!(
                    b.term,
                    ir::Term::Jmp(_) | ir::Term::Jcc { .. } | ir::Term::Jcz { .. } | ir::Term::Ret
                )
            });
            if !ok_blocks {
                continue;
            }
            let ok_insns = f.fun.nodes.values().all(|n| {
                let ir::Node::Insn(i) = n else { return false };
                let m = i.mnemonic();
                if matches!(m, M::Call | M::Push | M::Pop | M::Leave) || fx.writes_rsp(i) {
                    return false;
                }
                if i.memory_base() == Register::RSP || i.memory_index() == Register::RSP {
                    return false;
                }
                !(0..i.op_count())
                    .any(|op| i.op_kind(op) == OpKind::Register && fx::gpr(i.op_register(op)) == Some(fx::RSP))
            });
            if ok_insns {
                inline_targets.insert(t, f.fun.clone());
            }
        }
        if !inline_targets.is_empty() {
            let caller_keys: Vec<u64> = funs.keys().copied().collect();
            for ek in caller_keys {
                let has_call = {
                    let f = &funs[&ek];
                    f.cfg.is_some()
                        && f.fun.nodes.values().any(|n| {
                            matches!(n, ir::Node::Insn(i) if i.mnemonic() == M::Call && ir::is_near(i) && inline_targets.contains_key(&i.near_branch_target()))
                        })
                };
                if !has_call {
                    continue;
                }
                let mut fun = funs[&ek].fun.clone();
                let mut changed = false;
                for site_id in 1_u64..=16 {
                    let mut found: Option<(usize, usize, u64, u64)> = None;
                    for (bi, b) in fun.blocks.iter().enumerate() {
                        for (pos, &va) in b.insns.iter().enumerate() {
                            if let Some(ir::Node::Insn(i)) = fun.nodes.get(&va) {
                                if i.mnemonic() == M::Call && ir::is_near(i) {
                                    let tgt = i.near_branch_target();
                                    if inline_targets.contains_key(&tgt) {
                                        found = Some((bi, pos, va, tgt));
                                        break;
                                    }
                                }
                            }
                        }
                        if found.is_some() {
                            break;
                        }
                    }
                    let Some((bi, pos, call_va, tgt)) = found else { break };
                    let callee = &inline_targets[&tgt];
                    let call_next = if let Some(ir::Node::Insn(ci)) = fun.nodes.get(&call_va) {
                        call_va + ci.len() as u64
                    } else {
                        call_va
                    };
                    fun.nodes.remove(&call_va);
                    let orig_term = fun.blocks[bi].term.clone();
                    let after_insns: Vec<u64> = fun.blocks[bi].insns.split_off(pos + 1);
                    fun.blocks[bi].insns.pop(); // remove call_va
                    let cont_start = after_insns.first().copied().unwrap_or(call_next);
                    let cont_bi = fun.blocks.len();
                    fun.blocks.push(ir::Block {
                        start: cont_start,
                        insns: after_insns,
                        term: orig_term,
                        succs: vec![],
                    });
                    let callee_base = fun.blocks.len();
                    let map_va = |orig: u64| -> u64 { (1u64 << 62) | (site_id << 32) | (orig & 0xffff_ffff) };
                    for (&ova, node) in &callee.nodes {
                        fun.nodes.insert(map_va(ova), node.clone());
                    }
                    for cb in &callee.blocks {
                        let mut nins: Vec<u64> = cb.insns.iter().map(|&v| map_va(v)).collect();
                        let nterm = match cb.term {
                            ir::Term::Jmp(x) => ir::Term::Jmp(callee_base + x),
                            ir::Term::Jcc { cc, taken, fall } => ir::Term::Jcc {
                                cc,
                                taken: callee_base + taken,
                                fall: callee_base + fall,
                            },
                            ir::Term::Jcz { wide, taken, fall } => ir::Term::Jcz {
                                wide,
                                taken: callee_base + taken,
                                fall: callee_base + fall,
                            },
                            ir::Term::Ret => {
                                if let Some(ret_va) = nins.pop() {
                                    fun.nodes.remove(&ret_va);
                                }
                                ir::Term::Jmp(cont_bi)
                            }
                            _ => unreachable!(),
                        };
                        fun.blocks.push(ir::Block {
                            start: map_va(cb.start),
                            insns: nins,
                            term: nterm,
                            succs: vec![],
                        });
                    }
                    fun.blocks[bi].term = ir::Term::Jmp(callee_base);
                    changed = true;
                }
                if !changed {
                    continue;
                }
                for b in fun.blocks.iter_mut() {
                    b.succs = match &b.term {
                        ir::Term::Jmp(x) => vec![*x],
                        ir::Term::Jcc { taken, fall, .. } | ir::Term::Jcz { taken, fall, .. } => {
                            if taken == fall {
                                vec![*taken]
                            } else {
                                vec![*taken, *fall]
                            }
                        }
                        ir::Term::Switch { cases, .. } => {
                            let mut v: Vec<usize> = cases.iter().map(|c| c.1).collect();
                            v.sort();
                            v.dedup();
                            v
                        }
                        _ => vec![],
                    };
                }
                if let Ok(c) = cfg::analyze(&fun.blocks) {
                    if let Ok(fl) = flags::analyze(&fun, &c, &mut fx) {
                        let entry = funs.get_mut(&ek).unwrap();
                        entry.fun = fun;
                        entry.cfg = Some(c);
                        entry.fl = Some(fl);
                    }
                }
            }
        }
    }
    let text_lo = text.ranges().first().map(|r| r.va).unwrap_or(0);
    let text_hi = text.ranges().last().map(|r| r.va + r.bytes.len() as u64).unwrap_or(0);
    if text_hi >> 32 != 0 {
        return Err("code above 4 GiB".into());
    }
    let mut module = Module::default();
    // the link addresses of the C part are imported globals (the C part exports them): the code of the module does not depend on them
    if wasm::TLS_ON.with(|c| c.get()) != 0 {
        module.import_global("c", "__tls_base", true);
        wasm::GLOB_CTX.with(|c| c.set(module.import_global("c", "ss_ctx", false)));
    }
    if conf.teb {
        wasm::GLOB_TEB.with(|c| c.set(module.import_global("c", "ss_teb", false)));
    }
    if conf.hybrid_dispatch.is_some() {
        wasm::GLOB_HOOK.with(|c| c.set(module.import_global("c", "ss_dispatch_hook", false)));
    }
    if let Some((m, n)) = &conf.mem_import {
        if conf.tls_ctx {
            module.import_memory_shared(m, n, 1, 65536);
        } else {
            module.import_memory(m, n, 1, None);
        }
    } else {
        let name = if conf.hybrid_r.is_some() { "memory" } else { "mem" };
        if conf.tls_ctx {
            module.import_memory_shared("env", name, 1, 65536);
        } else {
            module.import_memory("env", name, 1, None);
        }
    }
    let ui = FuncType {
        params: vec![Ty::I64; 6],
        results: vec![Ty::I64],
    };
    let ui_ty = module.type_index(ui.clone());
    let import_sites: HashMap<u64, String> = a
        .resolved
        .iter()
        .filter_map(|(&va, r)| {
            if let ss_decode::Resolved::Import { name } = r {
                Some((va, name.clone()))
            } else {
                None
            }
        })
        .collect();
    let no_names: HashMap<String, u32> = HashMap::new();
    let mut effs: HashMap<u64, HashMap<u64, Eff>> = HashMap::new();
    for (&k, f) in &funs {
        if f.cfg.is_none() || (f.fl.is_none() && conf.hybrid_r.is_none()) {
            continue;
        }
        let mut m = HashMap::new();
        for b in &f.fun.blocks {
            for &va in &b.insns {
                m.insert(va, fx.eff(f.fun.insn(va)));
            }
        }
        effs.insert(k, m);
    }
    // dry lowering: which functions are supported by themselves
    let opts = Opts { teb: conf.teb };
    let empty_sigs: HashMap<u64, Sig> = HashMap::new();
    let empty_idx: HashMap<u64, u32> = HashMap::new();
    let no_ext: HashMap<u64, u32> = HashMap::new();
    let c_mode = conf.c_imports.is_some();
    let single_thread_rmw = conf.hybrid_r.is_some() && !conf.tls_ctx;
    let tls_shared = conf.tls_ctx;
    let mut c_imp_dry: HashMap<String, u32> = conf
        .c_imports
        .iter()
        .flat_map(|m| m.keys())
        .map(|n| (n.clone(), 0u32))
        .collect();
    if c_mode {
        // decision 0259: the x87 helpers of the C runtime (any of them may be asked for in the dry run; the real module imports the ones that are used)
        for (n, _, _) in lower::x87::HELPERS {
            c_imp_dry.insert((*n).to_string(), 0);
        }
    }
    let no_xplans: HashMap<u64, xabi::XPlan> = HashMap::new();
    let dry = Ctx {
        c_mode,
        single_thread_rmw,
        tls_shared,
        c_imp: &c_imp_dry,
        c_dispatch: 0,
        ext: &no_ext,
        hybrid_r: 0,
        sigs: &empty_sigs,
        fidx: &empty_idx,
        opts: &opts,
        dry: true,
        ui_ty,
        text_lo: text_lo as u32,
        mulhu: 0,
        mulhs: 0,
        divu128: 0,
        divs128: 0,
        import_sites: &import_sites,
        import_idx: &no_names,
        mx_window: c_mode && conf.hybrid_mx.is_some(),
        mx_slow_i64: 0,
        census: conf.census,
        hybrid_x: 0,
        vex_block: conf.hybrid_x.is_some(),
        xplans: &no_xplans,
        mx_addr: if conf.hybrid_mx.is_some() && c_mode { 1 } else { 0 },
        mx_buf: 0,
        mx_hyb: 0,
        mx_ld: if c_mode { 1 } else { 0 },
        mx_st: if c_mode { 1 } else { 0 },
        x87_ld: if c_mode { 1 } else { 0 },
        x87_st: if c_mode { 1 } else { 0 },
        progress_addr: 0,
        gs_ld: if c_mode { 1 } else { 0 },
        trap_stop: if c_mode { 1 } else { 0 },
        ti_helper: 0,
        fast_ind_leaves: &[],
        ti_limit: 0,
        ti_landing: 0,
        loop_slice: 0,
        spin_slice: 0,
        hyb_cas: 0,
        hyb_xchg: 0,
        hyb_xadd: 0,
        hyb_cmpxchg16b: 0,
        site_overrides: &site_ov_map,
        site_store32: 0,
        setjmp_landings: &setjmp_landings,
        landing_run: 0,
    };
    let no_skip: HashSet<u64> = HashSet::new();
    // decision 0185: a function whose dry-run wasm body exceeds the limits of the Config (bytes, locals, bytes x locals) stays on the C path
    let (lim_bytes, lim_locals, lim_cost) = (conf.max_fn_bytes, conf.max_fn_locals, conf.max_fn_cost);
    let keys: Vec<u64> = funs.keys().copied().collect();
    for &k in &keys {
        let f = funs.get_mut(&k).unwrap();
        if f.err.is_some() {
            continue;
        }
        if !conf.census && conf.hybrid_only.as_ref().is_some_and(|only| !only.contains(&k)) {
            f.err = Some("not selected for the new backend (hybrid)".to_string());
            continue;
        }
        let mut st = LowerStats::default();
        match lower::lower(
            &f.fun,
            f.cfg.as_ref().unwrap(),
            f.fl.as_ref().unwrap(),
            Sig::default(),
            &dry,
            &no_skip,
            &mut st,
        ) {
            Ok(body)
                if st.insn_errors.is_empty() && {
                    let (nb, nl) = (
                        body.code.len() as u64,
                        body.locals.iter().map(|r| r.0 as u64).sum::<u64>(),
                    );
                    nb > lim_bytes || nl > lim_locals || nb * nl > lim_cost
                } =>
            {
                let (nb, nl) = (body.code.len(), body.locals.iter().map(|r| r.0 as u64).sum::<u64>());
                let e = format!("over the size limit (hybrid): {} wasm bytes, {} locals", nb, nl);
                f.direct = vec![e.clone()];
                f.err = Some(e);
            }
            Ok(_) if !st.insn_errors.is_empty() => {
                for (e, n) in &st.insn_errors {
                    *rep.unsupported.entry(e.clone()).or_insert(0) += n;
                }
                f.err = Some(st.insn_errors.keys().next().unwrap().clone());
                f.direct = st.insn_errors.keys().cloned().collect();
            }
            Ok(_) => match if conf.hybrid_x.is_some() {
                Ok(())
            } else {
                xmm_check(f, &effs[&k])
            } {
                Ok(()) => f.callees = st.callees.clone(),
                Err(e) => {
                    f.direct = vec![e.clone()];
                    f.err = Some(e)
                }
            },
            Err(e) => {
                f.direct = vec![e.clone()];
                f.err = Some(e)
            }
        }
    }
    if let Some(only) = &conf.hybrid_only {
        for (k, f) in funs.iter_mut() {
            if f.err.is_none() && !only.contains(k) {
                f.err = Some("not selected for the new backend (hybrid)".to_string());
            }
        }
    }
    // decision 0270b (mt3w): a function whose flags a caller on the C path reads after the call stays on the C path (the wrapper of a direct function writes no flag to `FL`; flagread.rs)
    if conf.hybrid_r.is_some() {
        loop {
            let c_path: HashSet<u64> = entries
                .iter()
                .copied()
                .filter(|k| funs.get(k).is_none_or(|f| f.err.is_some()))
                .collect();
            let hit: Vec<u64> = flagread::read_after_call(&a, &c_path)
                .into_iter()
                .filter(|t| funs.get(t).is_some_and(|f| f.err.is_none()))
                .collect();
            if hit.is_empty() {
                break;
            }
            for t in hit {
                let f = funs.get_mut(&t).unwrap();
                f.err = Some(
                    "flags are read after a call of it by a caller on the C path (they do not cross the C wrapper)"
                        .to_string(),
                );
                f.direct = vec![f.err.clone().unwrap()];
            }
        }
    }
    for f in funs.values_mut() {
        f.closed = f.err.is_none();
    }
    // decision 0252 (what decision 0181 had as the opt-in `--opaque-stub`): a function whose flow analysis fails only because a flag is used in a way that has no recipe (`shr r, cl` followed by `jae` or `adc`:
    // the flags depend on cl == 0; a flag merged from such a definition; AF) has no flow graph, so it was opaque and every caller stayed on the C path. It is an ordinary function of the C path all the same: a compiled
    // caller calls it as a stub (the registers of the Windows x64 convention; every XMM passed and returned). A function that reads a flag that is live INTO it, or that cannot be decoded, stays opaque: its caller's flags
    // would have to be handed over. So does one that is not an ordinary function of the convention (`abi_helper`).
    let mut nocfg: BTreeSet<u64> = BTreeSet::new();
    for &k in swap_map.keys() {
        if entries.contains(&k) {
            nocfg.insert(k);
        }
    }
    for &k in &prune_entries {
        nocfg.insert(k);
    }
    if hybrid {
        for (k, f) in funs.iter_mut() {
            if f.opaque
                && f.cfg.is_none()
                && f.err.as_deref().is_some_and(|e| {
                    e.starts_with("flag read from a definition without recipe")
                        || e.starts_with("flag merge from a definition without recipe")
                        || e.starts_with("reads AF")
                })
                && abi_helper(&f.fun, &mut fx)
            {
                f.opaque = false;
                nocfg.insert(*k);
            }
        }
    }
    // Special entries whose wrappers cross the C/interp boundary or run hooks/HLE/SEH.
    let setjmp_callers: HashSet<u64> = funs
        .iter()
        .filter(|(_, f)| {
            f.fun
                .blocks
                .iter()
                .any(|b| matches!(b.term, ir::Term::Tail(g) if setjmp_landings.contains(&g)))
        })
        .map(|(&k, _)| k)
        .collect();
    let mut force_keep_stack: HashSet<u64> = setjmp_callers.clone();
    force_keep_stack.extend(explicit_hooks.iter().copied());
    force_keep_stack.extend(hle_map.keys().copied());
    let mut force_abi_ext: HashSet<u64> = explicit_hooks.iter().copied().collect();
    force_abi_ext.extend(hle_map.keys().copied());
    extra_called_from_c.extend(seh_entries.iter().copied());
    extra_called_from_c.extend(explicit_hooks.iter().copied());
    extra_called_from_c.extend(hle_map.keys().copied());
    extra_called_from_c.extend(setjmp_landings.iter().copied());
    if hybrid {
        propagate_hybrid(&mut funs, &setjmp_landings);
    } else {
        propagate_closed(&mut funs, &conf.roots);
    }
    // which root reasons block the most functions (by reverse reachability over the direct call graph)
    if conf.census {
        let mut callers: HashMap<u64, Vec<u64>> = HashMap::new();
        for (&k, f) in &funs {
            for b in &f.fun.blocks {
                if let ir::Term::Tail(g) = b.term {
                    callers.entry(g).or_default().push(k);
                }
                for &va in &b.insns {
                    let i = f.fun.insn(va);
                    if i.mnemonic() == iced_x86::Mnemonic::Call && ir::is_near(i) {
                        callers.entry(i.near_branch_target()).or_default().push(k);
                    }
                }
            }
        }
        let mut blocked: BTreeMap<String, (usize, usize, usize)> = BTreeMap::new();
        for (&k, f) in &funs {
            let Some(e) = &f.err else { continue };
            if e.starts_with("calls a function") || e.starts_with("tail-jumps") || e.starts_with("not in the selection")
            {
                continue;
            }
            let mut seen: HashSet<u64> = HashSet::new();
            let mut work = vec![k];
            while let Some(x) = work.pop() {
                if seen.insert(x) {
                    if let Some(cs) = callers.get(&x) {
                        work.extend(cs.iter().copied());
                    }
                }
            }
            let ins: usize = seen.iter().map(|x| funs[x].fun.nodes.len()).sum();
            let ent = blocked.entry(first_word(e)).or_insert((0, 0, 0));
            ent.0 += 1;
            ent.1 += seen.len();
            ent.2 += ins;
        }
        rep.blocked = blocked;
    }
    let pdata_saved: HashMap<u64, u16> = if hybrid { pdata_saved_gprs(&pe) } else { HashMap::new() };
    let sol = loop {
        let closed: Vec<u64> = funs
            .iter()
            .filter(|(_, f)| if hybrid { !f.opaque && f.cfg.is_some() } else { f.closed })
            .map(|(&k, _)| k)
            .collect();
        let sol = solve(
            &funs,
            &closed,
            &nocfg,
            &effs,
            &extra_called_from_c,
            &pdata_saved,
            &force_keep_stack,
            &force_abi_ext,
            &seh_entries,
            &prune_entries,
            &setjmp_landings,
            conf,
            &mut fx,
        );
        rep.pres_iterations += sol.pres_iterations;
        rep.sig_iterations += sol.sig_iterations;
        rep.indirect_violations = sol.violations.len();
        if !sol.unbalanced.is_empty() {
            for v in &sol.unbalanced {
                let f = funs.get_mut(v).unwrap();
                f.closed = false;
                f.opaque = true;
                f.err = Some("RSP at a return or tail jump is not its entry value (a continuation entry inside another frame, or a callee that pops)".to_string());
                f.direct = vec![f.err.clone().unwrap()];
                rep.unbalanced += 1;
            }
            if hybrid {
                propagate_hybrid(&mut funs, &setjmp_landings);
            } else {
                propagate_closed(&mut funs, &conf.roots);
            }
            continue;
        }
        break sol;
    };
    let closed: Vec<u64> = funs.iter().filter(|(_, f)| f.closed).map(|(&k, _)| k).collect();
    let closed_set: HashSet<u64> = closed.iter().copied().collect();
    for &ov_va in site_ov_map.keys() {
        if !closed.iter().any(|k| funs[k].fun.nodes.contains_key(&ov_va)) {
            return Err(format!("site override {ov_va:#x} belongs to an uncompiled function"));
        }
    }
    if conf.interp_fallback {
        for &sc in &setjmp_callers {
            if !closed_set.contains(&sc) {
                eprintln!(
                    "warning: setjmp caller {sc:#x} was not compiled ({:?})",
                    funs.get(&sc).and_then(|f| f.err.as_deref())
                );
            }
        }
    }
    rep.noreturn = sol.noreturn.len();
    let (pres, skip, elided, sigs) = (&sol.pres, &sol.skip, &sol.elided, &sol.sigs);
    let exported = |k: u64| conf.export.as_ref().is_some_and(|s| s.is_empty() || s.contains(&k));
    let mut xplans: HashMap<u64, xabi::XPlan> = HashMap::new();
    let mut xsums: HashMap<u64, xabi::XSum> = HashMap::new();
    if conf.hybrid_x.is_some() {
        let mut m: HashMap<u64, (&ir::Fun, &cfg::Cfg, &HashMap<u64, Eff>)> = HashMap::new();
        for (&k, f) in &funs {
            if let (Some(c), Some(e)) = (f.cfg.as_ref(), effs.get(&k)) {
                m.insert(k, (&f.fun, c, e));
            }
        }
        let mut sums = xabi::summaries(&m, &import_sites);
        for &k in funs.keys() {
            if !m.contains_key(&k)
                || swap_map.contains_key(&k)
                || prune_entries.contains(&k)
                || seh_entries.contains(&k)
                || hook_map.contains_key(&k)
                || hle_map.contains_key(&k)
                || setjmp_landings.contains(&k)
            {
                sums.insert(
                    k,
                    xabi::XSum {
                        xin: xabi::ALLX,
                        xw: xabi::ALLX,
                    },
                );
            }
        }
        for (&k, x) in &sums {
            xsums.insert(k, *x);
        }
        for &k in &closed {
            let (f, c, e) = m[&k];
            xplans.insert(k, xabi::plan(f, c, e, &sums, &import_sites));
        }
    }
    // decision 0285: which of the lowered functions fit the uniform indirect-call signature (the predicate of the standalone adapters below, plus: no XMM register read or written, also by the callees; no stack popped by the callee)
    let fit_why = |k: u64| -> Vec<String> {
        let mut why: Vec<String> = Vec::new();
        if seh_entries.contains(&k)
            || hook_map.contains_key(&k)
            || hle_map.contains_key(&k)
            || setjmp_callers.contains(&k)
            || setjmp_landings.contains(&k)
        {
            why.push("special wrapper (SEH/hook/HLE/setjmp)".to_string());
            return why;
        }
        let (real_in, _, _, _) = liveness(&funs[&k], &effs[&k], sigs, pres, &sol.noreturn, 0, &skip[&k]);
        let fits = ARG_REGS | (1 << RAX);
        if real_in & !fits != 0 {
            why.push(format!("reads {:#06x}", real_in & !fits));
        }
        if pres[&k] & CALLEE_SAVED != CALLEE_SAVED {
            why.push(format!("does not preserve {:#06x}", !pres[&k] & CALLEE_SAVED));
        }
        if sigs[&k].rsp != 0 {
            why.push("pops the stack".to_string());
        }
        match xsums.get(&k) {
            Some(x) if x.xin != 0 || (x.xw & !crate::xabi::IMP_W) != 0 => {
                why.push(format!("xmm in {:#06x} written {:#06x}", x.xin, x.xw))
            }
            Some(_) => {}
            None => why.push("xmm unknown (no hybrid-x summary)".to_string()),
        }
        why
    };
    let fit_map: HashMap<u64, Vec<String>> = if c_mode {
        closed.iter().map(|&k| (k, fit_why(k))).collect()
    } else {
        HashMap::new()
    };
    let typed_cfg: Option<(u32, u32)> = conf
        .hybrid_dispatch
        .filter(|_| c_mode && conf.hybrid_progress.is_some() && conf.hybrid_x.is_some());
    let any_loop = closed.iter().any(|k| {
        let cfg = funs[k].cfg.as_ref().unwrap();
        !cfg.reducible || cfg.is_header.iter().any(|&h| h)
    });
    let mut fit: Vec<u64> = closed
        .iter()
        .copied()
        .filter(|k| fit_map.get(k).is_some_and(|w| w.is_empty()))
        .collect();
    fit.sort();
    // a module whose lowered functions hold no indirect call gets nothing (no helper, no adapters, no table)
    let n_ind_sites: usize = closed
        .iter()
        .map(|k| funs[k].fun.nodes.iter().filter(|(va, n)| matches!(n, ir::Node::Insn(i) if i.mnemonic() == iced_x86::Mnemonic::Call && !ir::is_near(i) && !import_sites.contains_key(*va))).count())
        .sum();
    let typed = typed_cfg.is_some() && !fit.is_empty() && n_ind_sites > 0;
    // imports used by the functions that are compiled (a call or tail jump through a resolved IAT slot), then the helpers
    let mut import_idx: HashMap<String, u32> = HashMap::new();
    let mut c_imp: HashMap<String, u32> = HashMap::new();
    {
        let mut names: BTreeSet<String> = BTreeSet::new();
        for &k in &closed {
            for &va in funs[&k].fun.nodes.keys() {
                if let Some(n) = import_sites.get(&va) {
                    names.insert(n.clone());
                }
            }
        }
        for n in names {
            if c_mode {
                let key = n.rsplit('!').next().unwrap_or(&n).to_string();
                let map_key = if conf.c_imports.as_ref().is_some_and(|m| m.contains_key(&n)) {
                    n.clone()
                } else {
                    key.clone()
                };
                c_imp.entry(map_key.clone()).or_insert_with(|| {
                    let sym = conf
                        .c_imports
                        .as_ref()
                        .and_then(|m| m.get(&map_key))
                        .cloned()
                        .unwrap_or_else(|| format!("ss_imp_{key}"));
                    module.import_func(
                        "c",
                        &sym,
                        FuncType {
                            params: vec![],
                            results: vec![],
                        },
                    )
                });
                continue;
            }
            let idx = module.import_func(
                "env",
                &format!("imp_{n}"),
                FuncType {
                    params: vec![Ty::I64; 5],
                    results: vec![Ty::I64],
                },
            );
            import_idx.insert(n, idx);
        }
    }
    if c_mode {
        // decision 0259: the C runtime's x87 functions that the instructions of the compiled functions call (imported only by a module that has such instructions)
        let used = lower::x87::helpers_of(closed.iter().flat_map(|k| funs[k].fun.nodes.values()).filter_map(
            |n| match n {
                ir::Node::Insn(i) => Some(i),
                _ => None,
            },
        ));
        for name in used {
            let (params, results) = lower::x87::signature(name).expect("a planned helper has a signature");
            let idx = module.import_func(
                "c",
                name,
                FuncType {
                    params: params.to_vec(),
                    results: results.to_vec(),
                },
            );
            c_imp.insert(name.to_string(), idx);
        }
    }
    let dispatch_name: Option<&str> =
        conf.dispatch_export
            .as_deref()
            .or(if conf.xmod_dispatch { Some("xmod_call") } else { None });
    let c_dispatch = if c_mode {
        module.import_func(
            "c",
            "ss_hyb_dispatch",
            FuncType {
                params: vec![Ty::I64],
                results: vec![],
            },
        )
    } else {
        0
    };
    let gs_ld = if c_mode {
        module.import_func(
            "c",
            "ss_hyb_gs_ld8",
            FuncType {
                params: vec![Ty::I64],
                results: vec![Ty::I64],
            },
        )
    } else {
        0
    };
    // Not only when a trap is present: a VEX trap is known only while lowering. The engine exports the name in every build (gen_tables fixed list), so a separate module resolves it too.
    let trap_stop = if c_mode {
        module.import_func(
            "c",
            "ss_trap_stop",
            FuncType {
                params: vec![Ty::I64, Ty::I32, Ty::I32],
                results: vec![],
            },
        )
    } else {
        0
    };
    let need_slice = typed || (dispatch_name.is_some() && typed_cfg.is_some() && !entries.is_empty());
    let ti_slice = if need_slice {
        module.import_func(
            "c",
            "ss_hyb_slice",
            FuncType {
                params: vec![],
                results: vec![],
            },
        )
    } else {
        0
    };
    let loop_slice = if typed_cfg.is_some() && any_loop {
        module.import_func(
            "c",
            "ss_hyb_loop_slice",
            FuncType {
                params: vec![],
                results: vec![],
            },
        )
    } else {
        0
    };
    let any_spin = closed.iter().any(|k| {
        let c = funs[k].cfg.as_ref().unwrap();
        (0..c.n).any(|h| c.is_header[h] && cfg::spin_loop(&funs[k].fun, c, h))
    });
    let spin_slice = if typed_cfg.is_some() && any_spin {
        module.import_func(
            "c",
            "ss_hyb_spin_slice",
            FuncType {
                params: vec![],
                results: vec![],
            },
        )
    } else {
        0
    };
    let mx_cfg = if c_mode { conf.hybrid_mx } else { None };
    let (mut mx_hyb, mut mx_ld, mut mx_st) = (0, 0, 0);
    let need_mx_ctl = c_mode && closed.iter().any(|k| funs[k].fun.nodes.values().any(|n| matches!(n, ir::Node::Insn(i) if matches!(i.mnemonic(), iced_x86::Mnemonic::Ldmxcsr | iced_x86::Mnemonic::Stmxcsr))));
    if (conf.hybrid_mx.is_some() || need_mx_ctl) && c_mode {
        // MXCSR of the C path: ldmxcsr/stmxcsr and (when enabled) the slow path of the window go to its functions
        mx_ld = module.import_func(
            "c",
            "ss_mxcsr_load",
            FuncType {
                params: vec![Ty::I64],
                results: vec![],
            },
        );
        mx_st = module.import_func(
            "c",
            "ss_mxcsr_store",
            FuncType {
                params: vec![Ty::I64],
                results: vec![],
            },
        );
        if mx_cfg.is_some() {
            mx_hyb = module.import_func(
                "c",
                "ss_hyb_mx",
                FuncType {
                    params: vec![Ty::I32, Ty::I32],
                    results: vec![],
                },
            );
        }
    }
    // the x87 control word (fnstcw / fldcw) is state of the C path (ss_x87.c): the direct code calls its two helpers, imported only when a function of the module has one of the instructions
    let (mut x87_ld, mut x87_st) = (0, 0);
    if c_mode && closed.iter().any(|k| funs[k].fun.nodes.values().any(|n| matches!(n, ir::Node::Insn(i) if matches!(i.mnemonic(), iced_x86::Mnemonic::Fnstcw | iced_x86::Mnemonic::Fldcw)))) {
        x87_ld = module.import_func("c", "ss_x87_load_cw", FuncType { params: vec![Ty::I64], results: vec![] });
        x87_st = module.import_func("c", "ss_x87_store_cw", FuncType { params: vec![Ty::I64], results: vec![] });
    }
    // Atomic RMW C helpers (imported only when used by a compiled function in c_mode)
    let (mut hyb_cas, mut hyb_xchg, mut hyb_xadd, mut hyb_cmpxchg16b) = (0, 0, 0, 0);
    if c_mode {
        use iced_x86::{Mnemonic as M, OpKind};
        let (mut need_cas, mut need_xchg, mut need_xadd, mut need_cas16) = (false, false, false, false);
        for k in &closed {
            for n in funs[k].fun.nodes.values() {
                if let ir::Node::Insn(i) = n {
                    let m = i.mnemonic();
                    if m == M::Cmpxchg16b {
                        need_cas16 = true;
                    } else if m == M::Xchg && (i.op_kind(0) == OpKind::Memory || i.op_kind(1) == OpKind::Memory) {
                        need_xchg = true;
                    } else if m == M::Xadd && i.op_kind(0) == OpKind::Memory {
                        need_xadd = true;
                    } else if i.has_lock_prefix() || (m == M::Cmpxchg && i.op_kind(0) == OpKind::Memory) {
                        need_cas = true;
                    }
                }
            }
        }
        if need_cas {
            hyb_cas = module.import_func(
                "c",
                "ss_hyb_cas",
                FuncType {
                    params: vec![Ty::I64, Ty::I32, Ty::I64, Ty::I64],
                    results: vec![Ty::I64],
                },
            );
        }
        if need_xchg {
            hyb_xchg = module.import_func(
                "c",
                "ss_hyb_xchg",
                FuncType {
                    params: vec![Ty::I64, Ty::I32, Ty::I64],
                    results: vec![Ty::I64],
                },
            );
        }
        if need_xadd {
            hyb_xadd = module.import_func(
                "c",
                "ss_hyb_xadd",
                FuncType {
                    params: vec![Ty::I64, Ty::I32, Ty::I64],
                    results: vec![Ty::I64],
                },
            );
        }
        if need_cas16 {
            hyb_cmpxchg16b = module.import_func(
                "c",
                "ss_hyb_cmpxchg16b",
                FuncType {
                    params: vec![Ty::I64, Ty::I64, Ty::I64, Ty::I64, Ty::I64],
                    results: vec![Ty::I32],
                },
            );
        }
    }
    // Special C runtime helpers (imported only when needed by this module in c_mode)
    let mut swap_imps: HashMap<u64, u32> = HashMap::new();
    let mut hle_imps: HashMap<u64, u32> = HashMap::new();
    let (mut interp_call, mut seh_run, mut landing_run, mut prune_stop, mut hook_target, mut site_store32) =
        (0, 0, 0, 0, 0, 0);
    let interp_entries: Vec<u64> = if conf.interp_fallback && hybrid {
        entries
            .iter()
            .copied()
            .filter(|k| !closed_set.contains(k) && !swap_map.contains_key(k) && !prune_entries.contains(k))
            .collect()
    } else {
        vec![]
    };
    if c_mode {
        for &(va, ref name) in &conf.swap_entries {
            if entries.contains(&va) {
                let idx = module.import_func(
                    "c",
                    &format!("ss_swap_{name}"),
                    FuncType {
                        params: vec![],
                        results: vec![],
                    },
                );
                swap_imps.insert(va, idx);
            }
        }
        for &(va, ref name) in &conf.hle_entries {
            if entries.contains(&va) {
                let idx = module.import_func(
                    "c",
                    &format!("ss_hle_{name}"),
                    FuncType {
                        params: vec![],
                        results: vec![Ty::I32],
                    },
                );
                hle_imps.insert(va, idx);
            }
        }
        if !interp_entries.is_empty() {
            interp_call = module.import_func(
                "c",
                "ss_interp_call",
                FuncType {
                    params: vec![Ty::I64],
                    results: vec![],
                },
            );
        }
        if !seh_entries.is_empty() {
            seh_run = module.import_func(
                "c",
                "ss_seh_run",
                FuncType {
                    params: vec![Ty::I64],
                    results: vec![],
                },
            );
        }
        if !setjmp_callers.is_empty() && closed.iter().any(|k| setjmp_callers.contains(k)) {
            landing_run = module.import_func(
                "c",
                "ss_landing_run",
                FuncType {
                    params: vec![Ty::I64],
                    results: vec![],
                },
            );
        }
        if !prune_stubs.is_empty() {
            prune_stop = module.import_func(
                "c",
                "ss_prune_stop",
                FuncType {
                    params: vec![Ty::I64],
                    results: vec![],
                },
            );
        }
        if !hook_map.is_empty() {
            hook_target = module.import_func(
                "c",
                "ss_hook_target",
                FuncType {
                    params: vec![Ty::I64, Ty::I64],
                    results: vec![Ty::I64],
                },
            );
        }
        if !site_ov_map.is_empty() {
            site_store32 = module.import_func(
                "c",
                "ss_site_store32",
                FuncType {
                    params: vec![Ty::I64, Ty::I64, Ty::I32, Ty::I32],
                    results: vec![],
                },
            );
        }
    }
    rep.imports = import_idx.len();
    // hybrid mode: external/special callees (`ext_idx`) are invoked through R[]/X[] (zero c.f_<va> imports when `interp_fallback` is true)
    let hybrid_r = conf.hybrid_r.unwrap_or(0);
    let used_ext: HashSet<u64> = funs
        .values()
        .filter(|f| f.closed)
        .flat_map(|f| call_targets(&f.fun))
        .collect();
    let ext: Vec<u64> = if hybrid && !conf.interp_fallback {
        funs.iter()
            .filter(|(k, f)| {
                !f.opaque
                    && !f.closed
                    && used_ext.contains(k)
                    && !swap_map.contains_key(k)
                    && !prune_entries.contains(k)
            })
            .map(|(&k, _)| k)
            .collect()
    } else {
        vec![]
    };
    let mut ext_idx: HashMap<u64, u32> = HashMap::new();
    for (&va, &idx) in &swap_imps {
        ext_idx.insert(va, idx);
    }
    for &k in &ext {
        let idx = module.import_func(
            "c",
            &format!("f_{k:x}"),
            FuncType {
                params: vec![],
                results: vec![],
            },
        );
        ext_idx.insert(k, idx);
    }
    rep.ext = if conf.interp_fallback {
        interp_entries.len()
    } else {
        ext.len()
    };
    // MXCSR window / x86 integer-indefinite helpers (host functions) and the global that says MXCSR is in the default state
    let need_cvtt = closed.iter().any(|k| funs[k].fun.nodes.values().any(|n| matches!(n, ir::Node::Insn(i) if matches!(i.mnemonic(), iced_x86::Mnemonic::Cvttsd2si | iced_x86::Mnemonic::Cvttss2si | iced_x86::Mnemonic::Cvtsd2si | iced_x86::Mnemonic::Cvtss2si))));
    let mut mx_slow_i64 = 0;
    let need_mx_helpers = (c_mode && conf.hybrid_mx.is_some()) || need_cvtt;
    // (the helpers used to be host imports; in the pilot the module is merged with the C path and has no host, so they are functions of the module: see below)
    // globals: 0 = mx_ok (MXCSR in the state the window rule assumes), 1 = MXCSR, 2 = x87 control word, 3 = direct-wasm loop preemption countdown
    module.globals.push((1, Some("mx_ok".into())));
    module.globals.push((0x1f80, Some("mxcsr".into())));
    module.globals.push((0x27f, Some("fpucw".into())));
    if loop_slice != 0 {
        debug_assert_eq!(module.globals.len(), 3);
        module.globals.push((4096, None));
    }
    let h2 = FuncType {
        params: vec![Ty::I64, Ty::I64],
        results: vec![Ty::I64],
    };
    let mulhu = module.add_func(h2.clone(), mulhu_body(false));
    let mulhs = module.add_func(h2, mulhu_body(true));
    let h3 = FuncType {
        params: vec![Ty::I64, Ty::I64, Ty::I64],
        results: vec![Ty::I64],
    };
    let divu128 = module.add_func(h3.clone(), divu128_body());
    let divs128 = module.add_func(h3, divs128_body(divu128));
    if need_mx_helpers {
        // mx_slow_i64(op, a, _): cvttsd2si with the x86 integer indefinite (op 0: 32 bit, 1: 64 bit)
        let mut c = Code::new();
        let cmp = |c: &mut Code, lo: f64, hi: f64| {
            c.local_get(1);
            c.f64_const(lo);
            c.raw(&[0x66]); // f64.ge
            c.local_get(1);
            c.f64_const(hi);
            c.raw(&[0x63]); // f64.lt
            c.raw(&[0x71]); // i32.and
        };
        c.local_get(0);
        c.if_ty(Ty::I64);
        cmp(&mut c, -9223372036854775808.0, 9223372036854775808.0);
        c.if_ty(Ty::I64);
        c.local_get(1);
        c.raw(&[0xb0]); // i64.trunc_f64_s
        c.else_();
        c.i64_const(i64::MIN);
        c.end();
        c.else_();
        cmp(&mut c, -2147483648.0, 2147483648.0);
        c.if_ty(Ty::I64);
        c.local_get(1);
        c.raw(&[0xaa, 0xad]); // i32.trunc_f64_s, i64.extend_i32_u
        c.else_();
        c.i64_const(0x8000_0000);
        c.end();
        c.end();
        mx_slow_i64 = module.add_func(
            FuncType {
                params: vec![Ty::I32, Ty::F64, Ty::F64],
                results: vec![Ty::I64],
            },
            Body {
                locals: vec![],
                code: c,
            },
        );
    }
    // decision 0181: the directed-rounding helpers (hybrid mode) + outlined MXCSR window/cold helpers
    if c_mode {
        rcgen::install(&mut module);
        if let Some((mx_addr, mx_buf)) = mx_cfg {
            rcgen::install_mx_helpers(&mut module, mx_addr, mx_buf, mx_hyb);
        }
    }
    // decision 0285: the shared helper of the typed indirect call: landing / hook / pseudo-VA checks, then the table of adapters (hashed by the target)
    let ut_ft = FuncType {
        params: vec![Ty::I64; 7],
        results: vec![Ty::I32, Ty::I64],
    };
    let mut ti_k = 0u32;
    let ti_helper = if typed {
        let (_lim, landing) = typed_cfg.unwrap();
        ti_k = (8 * fit.len() as u32)
            .max(16)
            .next_power_of_two()
            .trailing_zeros()
            .min(16);
        let ut_idx = module.type_index(ut_ft.clone());
        let mut c = Code::new();
        let l_off = c.tls_or_abs(0x358, landing);
        c.i32_load(l_off);
        c.hook_load();
        c.i32_or();
        c.local_get(6);
        c.i64_const(32);
        c.i64_shr_u();
        c.i32_wrap_i64();
        c.i32_or();
        c.if_();
        c.i32_const(0);
        c.i64_const(0);
        c.return_();
        c.end();
        for l in 0..7 {
            c.local_get(l);
        }
        c.local_get(6);
        c.i32_wrap_i64();
        c.i32_const(text_lo as i32);
        c.i32_sub();
        c.i32_const(0x9E37_79B1u32 as i32);
        c.i32_mul();
        c.i32_const((32 - ti_k) as i32);
        c.i32_shr_u();
        c.call_indirect(ut_idx, 0);
        module.add_func(
            ut_ft.clone(),
            Body {
                locals: vec![],
                code: c,
            },
        )
    } else {
        0
    };
    // Pure-WASM intra-module indirect dispatch fast path: avoids the C round-trip (`c.ss_hyb_dispatch` ->
    // `ss_dispatch_core` -> `ss_direct_call` -> `direct_call_<mod>`) for intra-module indirect targets that
    // miss `ti_helper`. Placeholder body is patched right after `emit_dispatch_table` creates `didx`.
    let local_dispatch_slot: Option<(usize, u32, u32)> = if hybrid && dispatch_name.is_some() {
        typed_cfg.map(|(_lim, landing)| {
            let slot = module.bodies.len();
            let idx = module.add_func(
                FuncType {
                    params: vec![Ty::I64],
                    results: vec![],
                },
                Body {
                    locals: vec![],
                    code: Code::new(),
                },
            );
            if conf.names {
                module.names.push((idx, "local_dispatch".into()));
            }
            (slot, idx, landing)
        })
    } else {
        None
    };
    let fast_dispatch = local_dispatch_slot.map_or(c_dispatch, |(_, idx, _)| idx);
    // Emit pre-body () -> () stubs for pruned entries, SEH entries, uncompiled interp fallbacks, and compiled hook/HLE entries so direct calls route through ext_idx.
    let void_ft = FuncType {
        params: vec![],
        results: vec![],
    };
    let mut interp_stubs: HashMap<u64, u32> = HashMap::new();
    if hybrid {
        for &k in &prune_stubs {
            let mut c = Code::new();
            c.i64_const(k as i64);
            c.call(prune_stop);
            c.unreachable();
            let idx = module.add_func(
                void_ft.clone(),
                Body {
                    locals: vec![],
                    code: c,
                },
            );
            if conf.names {
                module.names.push((idx, format!("f_{k:x}")));
            }
            ext_idx.insert(k, idx);
        }
        for &k in &seh_entries {
            if !entries.contains(&k) {
                continue;
            }
            let mut c = Code::new();
            let mut locals = Vec::new();
            if let Some(&orig5) = hook_map.get(&k) {
                locals.push((1, Ty::I64));
                emit_hook_guard(&mut c, k, orig5, hook_target, c_dispatch, 0);
            }
            c.i64_const(k as i64);
            c.call(seh_run);
            let idx = module.add_func(void_ft.clone(), Body { locals, code: c });
            if conf.names {
                module.names.push((idx, format!("f_{k:x}")));
            }
            ext_idx.insert(k, idx);
        }
        for &k in &interp_entries {
            let mut c = Code::new();
            let mut locals = Vec::new();
            if let Some(&orig5) = hook_map.get(&k) {
                locals.push((1, Ty::I64));
                emit_hook_guard(&mut c, k, orig5, hook_target, c_dispatch, 0);
            }
            if let Some(&hle_fn) = hle_imps.get(&k) {
                c.call(hle_fn);
                c.if_();
                c.return_();
                c.end();
            }
            c.i64_const(k as i64);
            c.call(interp_call);
            let idx = module.add_func(void_ft.clone(), Body { locals, code: c });
            if conf.names && !seh_entries.contains(&k) {
                module.names.push((idx, format!("f_{k:x}")));
            }
            interp_stubs.insert(k, idx);
            if !seh_entries.contains(&k) {
                ext_idx.insert(k, idx);
            }
        }
        // Issue #3365: a hook point whose entry is an import of the C path, a swap or a pruned stub gets the entry guard in front of that stub (the
        // interp stubs, the SEH stubs and the closed wrappers below have it already). The table of `ss_hook_register` names every hook point, so each one is guarded.
        let mut unguarded: Vec<u64> = hook_map
            .keys()
            .copied()
            .filter(|k| ext_idx.contains_key(k) && !interp_stubs.contains_key(k) && !seh_entries.contains(k))
            .collect();
        unguarded.sort_unstable();
        for k in unguarded {
            let mut c = Code::new();
            emit_hook_guard(&mut c, k, hook_map[&k], hook_target, c_dispatch, 0);
            c.call(ext_idx[&k]);
            let idx = module.add_func(
                void_ft.clone(),
                Body {
                    locals: vec![(1, Ty::I64)],
                    code: c,
                },
            );
            if conf.names {
                module.names.push((idx, format!("f_{k:x}")));
            }
            ext_idx.insert(k, idx);
        }
        // Pre-emit wrappers for compiled non-SEH hook/HLE entries using their known post-stub body indices.
        let hook_hle_compiled: Vec<(usize, u64)> = closed
            .iter()
            .enumerate()
            .filter(|(_, k)| !seh_entries.contains(k) && (hook_map.contains_key(k) || hle_imps.contains_key(k)))
            .map(|(pos, &k)| (pos, k))
            .collect();
        let future_base = module.n_imported_funcs + module.funcs.len() as u32 + hook_hle_compiled.len() as u32;
        for (pos, k) in hook_hle_compiled {
            let body_idx = future_base + pos as u32;
            let hk = hook_map.get(&k).map(|&orig5| (orig5, hook_target, c_dispatch));
            let hl = hle_imps.get(&k).copied();
            let nm = if conf.names { Some(format!("f_{k:x}")) } else { None };
            let idx = emit_body_wrapper(&mut module, k, body_idx, sigs[&k], hybrid_r, hk, hl, nm);
            ext_idx.insert(k, idx);
        }
    }
    // Issue #3365: a hook point has a guarded wrapper in `ext_idx` (every branch above that emits one for a hook point adds it there), so a candidate without
    // one is not generated or not guarded here, and it is left out.
    let guarded_hook_candidates: Vec<u64> = candidates
        .iter()
        .map(|&(va, _)| va)
        .filter(|va| ext_idx.contains_key(va))
        .collect();
    let n_helpers = module.funcs.len() as u32;
    let base_idx = module.n_imported_funcs + n_helpers;
    let mut body_fidx: HashMap<u64, u32> = HashMap::new();
    let mut fidx: HashMap<u64, u32> = HashMap::new();
    for (n, &k) in closed.iter().enumerate() {
        let idx = n as u32 + base_idx;
        body_fidx.insert(k, idx);
        fidx.insert(k, idx);
    }
    for (&k, &i) in &ext_idx {
        fidx.insert(k, i);
    }
    let (ti_limit, ti_landing) = if typed { typed_cfg.unwrap() } else { (0, 0) };
    let mut fast_ind_leaves: Vec<(u64, i32)> = Vec::new();
    if typed {
        for &k in &fit {
            let fun = &funs[&k].fun;
            if fun.blocks.len() == 1 && matches!(fun.blocks[0].term, ir::Term::Ret) && fun.blocks[0].insns.len() == 2 {
                let ins = fun.insn(fun.blocks[0].insns[0]);
                if ins.mnemonic() == iced_x86::Mnemonic::Lea
                    && ins.op_kind(0) == iced_x86::OpKind::Register
                    && ins.op_register(0) == iced_x86::Register::EAX
                    && ins.op_kind(1) == iced_x86::OpKind::Memory
                    && matches!(ins.memory_segment(), iced_x86::Register::None | iced_x86::Register::DS)
                    && ((ins.memory_base() == iced_x86::Register::RCX
                        && ins.memory_index() == iced_x86::Register::RCX
                        && ins.memory_index_scale() == 1)
                        || (ins.memory_base() == iced_x86::Register::None
                            && ins.memory_index() == iced_x86::Register::RCX
                            && ins.memory_index_scale() == 2))
                {
                    if let Ok(disp) = i32::try_from(ins.memory_displacement64() as i64) {
                        fast_ind_leaves.push((k, disp));
                    }
                }
            }
        }
        fast_ind_leaves.sort();
        fast_ind_leaves.truncate(4);
    }
    let cx = Ctx {
        c_mode,
        single_thread_rmw,
        tls_shared,
        c_imp: &c_imp,
        c_dispatch: fast_dispatch,
        ext: &ext_idx,
        hybrid_r,
        sigs,
        fidx: &fidx,
        opts: &opts,
        dry: false,
        ui_ty,
        text_lo: text_lo as u32,
        mulhu,
        mulhs,
        divu128,
        divs128,
        import_sites: &import_sites,
        import_idx: &import_idx,
        mx_window: c_mode && conf.hybrid_mx.is_some(),
        mx_slow_i64,
        census: false,
        hybrid_x: conf.hybrid_x.unwrap_or(0),
        vex_block: conf.hybrid_x.is_some(),
        xplans: &xplans,
        mx_addr: mx_cfg.map_or(0, |m| m.0),
        mx_buf: mx_cfg.map_or(0, |m| m.1),
        mx_hyb,
        mx_ld,
        mx_st,
        x87_ld,
        x87_st,
        progress_addr: conf.hybrid_progress.unwrap_or(0),
        gs_ld,
        trap_stop,
        ti_helper,
        fast_ind_leaves: &fast_ind_leaves,
        ti_limit,
        ti_landing,
        loop_slice,
        spin_slice,
        hyb_cas,
        hyb_xchg,
        hyb_xadd,
        hyb_cmpxchg16b,
        site_overrides: &site_ov_map,
        site_store32,
        setjmp_landings: &setjmp_landings,
        landing_run,
    };
    let mut rows: Vec<FnRow> = Vec::new();
    for &k in &closed {
        let f = &funs[&k];
        let mut st = LowerStats::default();
        let body = lower::lower(
            &f.fun,
            f.cfg.as_ref().unwrap(),
            f.fl.as_ref().unwrap(),
            sigs[&k],
            &cx,
            &skip[&k],
            &mut st,
        );
        match body {
            Ok(b) => {
                let size = b.code.len();
                rep.stats.insns += st.insns;
                rep.stats.hi_checks += st.hi_checks;
                rep.stats.mem_ops += st.mem_ops;
                rep.stats.indirect_calls += st.indirect_calls;
                rep.stats.switches += st.switches;
                rep.stats.mx_checked_ops += st.mx_checked_ops;
                rep.stats.trapped_vex.extend(st.trapped_vex);
                rep.stats.switch_br_table += st.switch_br_table;
                for (m, n) in st.by_mnemonic {
                    *rep.stats.by_mnemonic.entry(m).or_insert(0) += n;
                }
                let idx = module.add_func(sigs[&k].func_type(), b);
                debug_assert_eq!(idx, body_fidx[&k]);
                if conf.names {
                    module.names.push((idx, format!("f_{k:x}")));
                }
                rows.push(FnRow {
                    va: k,
                    insns: f.fun.nodes.len(),
                    native_bytes: f.fun.bytes(),
                    status: "ok".into(),
                    wasm_bytes: size,
                    sig_in: sigs[&k].inr,
                    sig_out: sigs[&k].out,
                    elided: elided[&k],
                    direct: vec![],
                    callees: vec![],
                    indirect: String::new(),
                });
            }
            Err(e) => {
                return Err(format!(
                    "internal: closed function {k:#x} failed in the real lowering: {e}"
                ))
            }
        }
    }
    rep.code_bytes = module.bodies[n_helpers as usize..]
        .iter()
        .map(|b| b.code.len() + 1)
        .sum();
    if typed {
        // decision 0285: one adapter per fitting function (key check, progress count and slice as ss_dispatch does after a lookup that hit, then the typed body), a bucket for the functions that share a slot, `miss` for the empty slots
        let (lim, _landing) = typed_cfg.unwrap();
        let pa = conf.hybrid_progress.unwrap();
        let n_before = module.bodies.len();
        let miss = {
            let mut c = Code::new();
            c.i32_const(0);
            c.i64_const(0);
            module.add_func(
                ut_ft.clone(),
                Body {
                    locals: vec![],
                    code: c,
                },
            )
        };
        let mut adapters: HashMap<u64, u32> = HashMap::new();
        for &k in &fit {
            let sg = sigs[&k];
            let res = sg.results();
            let cl = 7 + res.len() as u32;
            let mut c = Code::new();
            c.local_get(6);
            c.i64_const(k as i64);
            c.i64_ne();
            c.if_();
            c.i32_const(0);
            c.i64_const(0);
            c.return_();
            c.end();
            let pa_st = c.tls_or_abs(0x348, pa);
            let pa_ld = c.tls_or_abs(0x348, pa);
            c.i64_load(pa_ld);
            c.i64_const(1);
            c.i64_add();
            c.local_tee(cl);
            c.i64_store(pa_st);
            c.local_get(cl);
            let lim_ld = c.tls_or_abs(0x350, lim);
            c.i64_load(lim_ld);
            c.i64_ge_u();
            c.if_();
            c.call(ti_slice);
            c.end();
            c.i32_const(1);
            c.local_get(0);
            for r in sg.params() {
                match r {
                    1 => c.local_get(1),
                    2 => c.local_get(2),
                    8 => c.local_get(3),
                    9 => c.local_get(4),
                    0 => c.local_get(5),
                    _ => c.i64_const(0),
                }
            }
            c.call(fidx[&k]);
            for j in (0..res.len()).rev() {
                c.local_set(7 + j as u32);
            }
            match res.iter().position(|&r| r == RAX) {
                Some(j) => c.local_get(7 + j as u32),
                None => c.local_get(5),
            }
            let idx = module.add_func(
                ut_ft.clone(),
                Body {
                    locals: vec![(res.len() as u32 + 1, Ty::I64)],
                    code: c,
                },
            );
            if conf.names {
                module.names.push((idx, format!("ia_{k:x}")));
            }
            adapters.insert(k, idx);
        }
        let m = 1usize << ti_k;
        let slot = |va: u64| -> usize {
            (((va as u32).wrapping_sub(text_lo as u32)).wrapping_mul(0x9E37_79B1) >> (32 - ti_k)) as usize
        };
        let mut slots: Vec<Vec<u64>> = vec![Vec::new(); m];
        for &k in &fit {
            slots[slot(k)].push(k);
        }
        let mut table: Vec<u32> = vec![miss; m];
        let mut n_buckets = 0usize;
        let mut max_bucket = 0usize;
        for (si, ks) in slots.iter().enumerate() {
            match ks.len() {
                0 => {}
                1 => table[si] = adapters[&ks[0]],
                n => {
                    let mut c = Code::new();
                    for &k in ks {
                        for l in 0..7 {
                            c.local_get(l);
                        }
                        c.call(adapters[&k]);
                        c.local_set(8);
                        c.local_set(7);
                        c.local_get(7);
                        c.if_();
                        c.local_get(7);
                        c.local_get(8);
                        c.return_();
                        c.end();
                    }
                    c.i32_const(0);
                    c.i64_const(0);
                    table[si] = module.add_func(
                        ut_ft.clone(),
                        Body {
                            locals: vec![(1, Ty::I32), (1, Ty::I64)],
                            code: c,
                        },
                    );
                    n_buckets += 1;
                    max_bucket = max_bucket.max(n);
                }
            }
        }
        module.table_size = Some(m as u32);
        module.elems = vec![(0, table)];
        rep.indirect_adapters = fit.len();
        rep.adapter_bytes = module.bodies[n_before..]
            .iter()
            .map(|b| b.code.len() + 1)
            .sum::<usize>()
            + 3 * m;
        rep.typed_slots = m;
        rep.typed_buckets = n_buckets;
        rep.typed_max_bucket = max_bucket;
    }
    // decision 0285: the report column `indirect` and the counts of the fitting functions (the predicate above); in a build without the typed call the counts are a diagnostic only
    if c_mode {
        let mut fit_bytes = 0usize;
        for r in rows.iter_mut() {
            let why = &fit_map[&r.va];
            if why.is_empty() {
                let sg = sigs[&r.va];
                fit_bytes += 16 + 2 * sg.params().len() + 2 * sg.results().len();
                rep.indirect_fit += 1;
                r.indirect = "fit".to_string();
            } else {
                rep.indirect_nofit += 1;
                for w in why {
                    let key = w.split(' ').take(2).collect::<Vec<_>>().join(" ");
                    *rep.indirect_nofit_reasons.entry(key).or_insert(0) += 1;
                }
                r.indirect = format!("nofit: {}", why.join("; "));
            }
        }
        rep.indirect_fit_adapter_bytes = fit_bytes;
    }
    // adapters of the indirect-call signature for the functions that fit it (reads only rcx, rdx, r8, r9; preserves the callee-saved registers)
    let n_core = module.funcs.len();
    let _ = n_core;
    let mut elems: Vec<(u32, Vec<u32>)> = Vec::new();
    let mut n_adapters = 0;
    for &k in closed.iter().filter(|_| !c_mode) {
        let sg = sigs[&k];
        let (real_in, _, _, _) = liveness(&funs[&k], &effs[&k], sigs, pres, &sol.noreturn, 0, &skip[&k]);
        // the adapter passes rax as well: a function that reads rax only (a partial write such as `sete al` merges into the caller's value) fits
        let fits = ARG_REGS | (1 << RAX);
        if (real_in & !fits != 0 && !conf.adapt_all) || pres[&k] & CALLEE_SAVED != CALLEE_SAVED {
            rep.nonconforming += 1;
            if real_in & !fits != 0 {
                *rep.nonconf_reasons
                    .entry(format!("reads {:#06x}", real_in & !fits))
                    .or_insert(0) += 1;
            }
            if pres[&k] & CALLEE_SAVED != CALLEE_SAVED {
                *rep.nonconf_reasons
                    .entry(format!("does not preserve {:#06x}", !pres[&k] & CALLEE_SAVED))
                    .or_insert(0) += 1;
            }
            continue;
        }
        let res = sg.results();
        let mut c = Code::new();
        c.local_get(0);
        for r in sg.params() {
            match r {
                1 => c.local_get(1),
                2 => c.local_get(2),
                8 => c.local_get(3),
                9 => c.local_get(4),
                0 => c.local_get(5),
                _ => c.i64_const(0),
            }
        }
        c.call(fidx[&k]);
        for j in (0..res.len()).rev() {
            c.local_set(6 + j as u32);
        }
        match res.iter().position(|&r| r == RAX) {
            Some(j) => c.local_get(6 + j as u32),
            None => c.local_get(5),
        }
        let locals = if res.is_empty() {
            vec![]
        } else {
            vec![(res.len() as u32, Ty::I64)]
        };
        let idx = module.add_func(ui.clone(), Body { locals, code: c });
        if conf.names {
            module.names.push((idx, format!("ia_{k:x}")));
        }
        elems.push(((k - text_lo) as u32, vec![idx]));
        n_adapters += 1;
    }
    // hybrid: an indirect call whose target stays on the C path: rsp, rcx, rdx, r8, r9, rax go to R[], rax comes back
    for &k in ext.iter().filter(|_| !c_mode) {
        let r = hybrid_r as i32;
        let mut c = Code::new();
        for (li, rg) in [(0u32, RSP), (1, 1), (2, 2), (3, 8), (4, 9), (5, RAX)] {
            let o = c.reg_base((r + 8 * rg as i32) as u32);
            c.local_get(li);
            c.i64_store(o);
        }
        c.call(ext_idx[&k]);
        let o = c.reg_base(r as u32);
        c.i64_load(o);
        let idx = module.add_func(
            ui.clone(),
            Body {
                locals: vec![],
                code: c,
            },
        );
        if conf.names {
            module.names.push((idx, format!("ia_{k:x}")));
        }
        elems.push(((k - text_lo) as u32, vec![idx]));
        n_adapters += 1;
    }
    rep.indirect_adapters += n_adapters;
    rep.adapter_bytes += module.bodies[n_core..].iter().map(|b| b.code.len() + 1).sum::<usize>();
    if !elems.is_empty() {
        module.table_size = Some((text_hi - text_lo) as u32);
        module.elems = elems;
    }
    // test adapters with the universal signature
    let mut exports: Vec<(String, u32)> = Vec::new();
    let n_before_test = module.funcs.len();
    if conf.export.is_some() {
        let u = FuncType {
            params: vec![Ty::I64; 16],
            results: vec![Ty::I64; 16],
        };
        for &k in &closed {
            if !exported(k) {
                continue;
            }
            let sg = sigs[&k];
            let mut c = Code::new();
            c.local_get(RSP as u32);
            for r in sg.params() {
                c.local_get(r as u32);
            }
            c.call(fidx[&k]);
            for r in sg.results().into_iter().rev() {
                c.local_set(r as u32);
            }
            for r in 0..16 {
                c.local_get(r);
            }
            let idx = module.add_func(
                u.clone(),
                Body {
                    locals: vec![],
                    code: c,
                },
            );
            if conf.names {
                module.names.push((idx, format!("t_{k:x}")));
            }
            exports.push((format!("t_{k:x}"), idx));
        }
    }
    rep.test_adapter_bytes = module.bodies[n_before_test..].iter().map(|b| b.code.len() + 1).sum();
    // hybrid: `w_<va>` (void, registers in R[]) for the C path and O(1) pure-WASM dispatch tables
    if hybrid {
        let n0 = module.funcs.len();
        let mut wrappers: Vec<(u64, DispatchTarget)> = Vec::with_capacity(entries.len());
        let mut seh_body_wrappers: Vec<(u64, DispatchTarget)> = Vec::with_capacity(seh_entries.len());
        let mut normal_w: HashMap<u64, DispatchTarget> = HashMap::new();
        // When emitting an O(1) dispatch table, share one trampoline per repeated (inr, out, rsp) signature
        // via call_indirect instead of emitting 59k individual ~200B `w_<va>` wrappers.
        let mut sig_groups: BTreeMap<(u16, u16, i64), Vec<u64>> = BTreeMap::new();
        for &k in &closed {
            if seh_entries.contains(&k) {
                let hk = hook_map.get(&k).map(|&orig5| (orig5, hook_target, c_dispatch));
                let hl = hle_imps.get(&k).copied();
                let nm = if conf.names { Some(format!("fb_{k:x}")) } else { None };
                let fb_idx = emit_body_wrapper(&mut module, k, body_fidx[&k], sigs[&k], hybrid_r, hk, hl, nm);
                seh_body_wrappers.push((k, DispatchTarget::Direct(fb_idx)));
                continue;
            }
            if ext_idx.contains_key(&k) {
                continue;
            }
            if dispatch_name.is_some() {
                let sg = sigs[&k];
                sig_groups.entry((sg.inr, sg.out, sg.rsp)).or_default().push(k);
            } else {
                let nm = if conf.names { Some(format!("f_{k:x}")) } else { None };
                let idx = emit_body_wrapper(&mut module, k, body_fidx[&k], sigs[&k], hybrid_r, None, None, nm);
                normal_w.insert(k, DispatchTarget::Direct(idx));
            }
        }
        if dispatch_name.is_some() {
            let mut body_slots: Vec<u32> = Vec::new();
            let base_slot = module.table_size.unwrap_or(0);
            for (_sig_key, ks) in sig_groups {
                if ks.len() == 1 {
                    let k = ks[0];
                    let nm = if conf.names { Some(format!("f_{k:x}")) } else { None };
                    let idx = emit_body_wrapper(&mut module, k, body_fidx[&k], sigs[&k], hybrid_r, None, None, nm);
                    normal_w.insert(k, DispatchTarget::Direct(idx));
                } else {
                    let sg = sigs[&ks[0]];
                    let body_ty = module.type_index(sg.func_type());
                    let tramp = emit_sig_trampoline(&mut module, body_ty, sg, hybrid_r);
                    for k in ks {
                        let slot = base_slot + body_slots.len() as u32;
                        body_slots.push(body_fidx[&k]);
                        normal_w.insert(k, DispatchTarget::Tramp { tramp, slot });
                    }
                }
            }
            if !body_slots.is_empty() {
                module.table_size = Some(base_slot + body_slots.len() as u32);
                module.elems.push((base_slot, body_slots));
            }
        }
        // Uncompiled SEH entries that have an interp stub (with optional hook/HLE guard) go into seh_body_wrappers too.
        for &k in &seh_entries {
            if !closed_set.contains(&k) {
                if let Some(&st_idx) = interp_stubs.get(&k) {
                    seh_body_wrappers.push((k, DispatchTarget::Direct(st_idx)));
                }
            }
        }
        if let Some(dname) = dispatch_name {
            for &e in &entries {
                if let Some(&idx) = ext_idx.get(&e) {
                    wrappers.push((e, DispatchTarget::Direct(idx)));
                } else if let Some(&tgt) = normal_w.get(&e) {
                    wrappers.push((e, tgt));
                }
            }
            let xmod_tick = if let (Some((lim, _)), Some(pa)) = (typed_cfg, conf.hybrid_progress) {
                let mut c = Code::new();
                c.local_get(0);
                c.if_();
                let pa_st = c.tls_or_abs(0x348, pa);
                let pa_ld = c.tls_or_abs(0x348, pa);
                c.i64_load(pa_ld);
                c.i64_const(1);
                c.i64_add();
                c.local_tee(1);
                c.i64_store(pa_st);
                c.local_get(1);
                let lim_ld = c.tls_or_abs(0x350, lim);
                c.i64_load(lim_ld);
                c.i64_ge_u();
                c.if_();
                c.call(ti_slice);
                c.end();
                c.end();
                Some(module.add_func(
                    FuncType {
                        params: vec![Ty::I32],
                        results: vec![],
                    },
                    Body {
                        locals: vec![(1, Ty::I64)],
                        code: c,
                    },
                ))
            } else {
                None
            };
            let didx = emit_dispatch_table(&mut module, &wrappers, text_lo, text_hi, xmod_tick, true);
            if let Some((slot, _idx, landing)) = local_dispatch_slot {
                let mut c = Code::new();
                let l_off = c.tls_or_abs(0x358, landing);
                c.i32_load(l_off);
                c.hook_load();
                c.i32_or();
                c.local_get(0);
                c.i64_const(32);
                c.i64_shr_u();
                c.i32_wrap_i64();
                c.i32_or();
                c.i32_eqz();
                c.if_();
                c.local_get(0);
                c.i32_wrap_i64();
                c.i32_const(1);
                c.call(didx);
                c.if_();
                c.return_();
                c.end();
                c.end();
                c.local_get(0);
                c.call(c_dispatch);
                module.bodies[slot] = Body {
                    locals: vec![],
                    code: c,
                };
            }
            if conf.names {
                module.names.push((didx, dname.to_string()));
            }
            exports.push((dname.to_string(), didx));
        } else {
            for &k in &closed {
                if let Some(&idx) = ext_idx.get(&k) {
                    exports.push((format!("f_{k:x}"), idx));
                } else if let Some(&DispatchTarget::Direct(idx)) = normal_w.get(&k) {
                    exports.push((format!("f_{k:x}"), idx));
                }
            }
        }
        if let Some(sname) = &conf.seh_export {
            let sidx = emit_dispatch_table(&mut module, &seh_body_wrappers, text_lo, text_hi, None, false);
            if conf.names {
                module.names.push((sidx, sname.clone()));
            }
            exports.push((sname.clone(), sidx));
        }
        rep.wrapper_bytes = module.bodies[n0..].iter().map(|b| b.code.len() + 1).sum();
    }
    for (n, i) in exports {
        module.exports.push((n, 0, i));
    }
    if conf.export_funcs {
        let named: HashSet<String> = module.exports.iter().map(|e| e.0.clone()).collect();
        for &k in &closed {
            let name = format!("f_{k:x}");
            if !named.contains(&name) {
                module.exports.push((name, 0, fidx[&k]));
            }
        }
    }
    let mut export_names = HashSet::new();
    for (n, _, _) in &module.exports {
        if !export_names.insert(n.as_str()) {
            return Err(format!("export name {n} is emitted twice"));
        }
    }
    let wasm = module.encode();
    rep.module_bytes = wasm.len();
    let mut all_rows: Vec<FnRow> = Vec::new();
    let mut closed_rows: HashMap<u64, FnRow> = rows.into_iter().map(|r| (r.va, r)).collect();
    for &k in &entries {
        if let Some(f) = funs.get(&k) {
            if let Some(mut r) = closed_rows.remove(&k) {
                if conf.census {
                    r.callees = call_targets(&f.fun);
                }
                all_rows.push(r);
            } else {
                let reason = f.err.clone().unwrap_or_else(|| "?".into());
                let c = rep.reasons.entry(first_word(&reason)).or_insert((0, 0));
                c.0 += 1;
                c.1 += f.fun.nodes.len();
                let mut direct = f.direct.clone();
                if direct.is_empty() && !reason.starts_with("calls a function") && !reason.starts_with("tail-jumps") {
                    direct.push(reason.clone());
                }
                all_rows.push(FnRow {
                    va: k,
                    insns: f.fun.nodes.len(),
                    native_bytes: f.fun.bytes(),
                    status: reason,
                    direct,
                    callees: if conf.census { call_targets(&f.fun) } else { vec![] },
                    sig_in: sigs.get(&k).map_or(0, |g| g.inr),
                    sig_out: sigs.get(&k).map_or(0, |g| g.out),
                    ..Default::default()
                });
            }
        } else {
            let reason = "not selected for the new backend (hybrid)".to_string();
            let c = rep.reasons.entry(first_word(&reason)).or_insert((0, 0));
            c.0 += 1;
            all_rows.push(FnRow {
                va: k,
                status: reason,
                ..Default::default()
            });
        }
    }
    rep.rows = all_rows;
    let fidx_out: BTreeMap<u64, u32> = fidx.into_iter().collect();
    Ok(Compiled {
        wasm,
        report: rep,
        fidx: fidx_out,
        guarded_hook_candidates,
    })
}

/// The entry guard of an inline hook point (decision 0105): while the 5 bytes at `k` are `orig5`, the entry goes on. Otherwise `ss_hook_target`
/// gives the target of the guest's `jmp rel32` (or stops the run on any other change), and the entry tail-dispatches there. For `k` below 4 GiB
/// the change is tested in wasm: the guest image is in the linear memory at its address (as `ss_ld` reads it), so the normal path calls no import.
fn emit_hook_guard(c: &mut Code, k: u64, orig5: u64, hook_target: u32, c_dispatch: u32, tmp: u32) {
    let call = |c: &mut Code| {
        c.i64_const(k as i64);
        c.i64_const(orig5 as i64);
        c.call(hook_target);
        c.local_tee(tmp);
        c.i64_const(0);
        c.i64_ne();
        c.if_();
        c.local_get(tmp);
        c.call(c_dispatch);
        c.return_();
        c.end();
    };
    if k >> 32 != 0 {
        call(c);
        return;
    }
    c.i32_const(k as u32 as i32);
    c.i64_load(0);
    c.i64_const(0xff_ffff_ffff);
    c.i64_and();
    c.i64_const(orig5 as i64);
    c.i64_ne();
    c.if_();
    call(c);
    c.end();
}

/// Emits a `() -> ()` wrapper loading `R[]` -> `body_idx` -> storing `R[]`, with optional hook-point and HLE entry guards.
#[allow(clippy::too_many_arguments)]
fn emit_body_wrapper(
    module: &mut Module,
    k: u64,
    body_idx: u32,
    sg: Sig,
    hybrid_r: u32,
    hook: Option<(u64, u32, u32)>,
    hle_imp: Option<u32>,
    name: Option<String>,
) -> u32 {
    let r = hybrid_r as i32;
    let res = sg.results();
    let rsp_local = res.len() as u32;
    let cs: Vec<usize> = (0..16)
        .filter(|&x| (CALLEE_SAVED & (1 << x)) != 0 && x != RSP && !res.contains(&x))
        .collect();
    let n_i64 = res.len() as u32 + 1 + cs.len() as u32;
    let hk_local = n_i64;
    let total_i64 = n_i64 + if hook.is_some() { 1 } else { 0 };
    let tls = wasm::TLS_ON.with(|x| x.get()) != 0;
    let tb = total_i64;
    let mut c = Code::new();
    if let Some((orig5, hook_target, c_dispatch)) = hook {
        emit_hook_guard(&mut c, k, orig5, hook_target, c_dispatch, hk_local);
    }
    if let Some(hle_fn) = hle_imp {
        c.call(hle_fn);
        c.if_();
        c.return_();
        c.end();
    }
    if tls {
        c.tls_base_get();
        c.local_set(tb);
        wasm::TLS_LOCAL.with(|x| x.set(tb));
    }
    for (n, &x) in cs.iter().enumerate() {
        let o = c.reg_base((r + 8 * x as i32) as u32);
        c.i64_load(o);
        c.local_set(rsp_local + 1 + n as u32);
    }
    let o = c.reg_base((r + 8 * RSP as i32) as u32);
    c.i64_load(o);
    c.local_tee(rsp_local);
    for rg in sg.params() {
        let o = c.reg_base((r + 8 * rg as i32) as u32);
        c.i64_load(o);
    }
    c.call(body_idx);
    for j in (0..res.len()).rev() {
        c.local_set(j as u32);
    }
    for (j, &rg) in res.iter().enumerate() {
        let o = c.reg_base((r + 8 * rg as i32) as u32);
        c.local_get(j as u32);
        c.i64_store(o);
    }
    let o = c.reg_base((r + 8 * RSP as i32) as u32);
    c.local_get(rsp_local);
    if sg.rsp != 0 {
        c.i64_const(sg.rsp);
        c.i64_add();
    }
    c.i64_store(o);
    for (n, &x) in cs.iter().enumerate() {
        let o = c.reg_base((r + 8 * x as i32) as u32);
        c.local_get(rsp_local + 1 + n as u32);
        c.i64_store(o);
    }
    let mut locals = vec![(total_i64, Ty::I64)];
    if tls {
        locals.push((1, Ty::I32));
        wasm::TLS_LOCAL.with(|x| x.set(u32::MAX));
    }
    let idx = module.add_func(
        FuncType {
            params: vec![],
            results: vec![],
        },
        Body { locals, code: c },
    );
    if let Some(nm) = name {
        module.names.push((idx, nm));
    }
    idx
}

#[derive(Clone, Copy)]
enum DispatchTarget {
    Direct(u32),
    Tramp { tramp: u32, slot: u32 },
}

/// Emits a signature-shared trampoline `(slot: i32) -> ()` that loads `R[]`, invokes table-0 `slot` via `call_indirect`, and stores `R[]`.
fn emit_sig_trampoline(module: &mut Module, body_ty: u32, sg: Sig, hybrid_r: u32) -> u32 {
    let r = hybrid_r as i32;
    let res = sg.results();
    let rsp_local = 1 + res.len() as u32;
    let cs: Vec<usize> = (0..16)
        .filter(|&x| (CALLEE_SAVED & (1 << x)) != 0 && x != RSP && !res.contains(&x))
        .collect();
    let total_i64 = res.len() as u32 + 1 + cs.len() as u32;
    let tls = wasm::TLS_ON.with(|x| x.get()) != 0;
    let tb = 1 + total_i64;
    let mut c = Code::new();
    if tls {
        c.tls_base_get();
        c.local_set(tb);
        wasm::TLS_LOCAL.with(|x| x.set(tb));
    }
    for (n, &x) in cs.iter().enumerate() {
        let o = c.reg_base((r + 8 * x as i32) as u32);
        c.i64_load(o);
        c.local_set(rsp_local + 1 + n as u32);
    }
    let o = c.reg_base((r + 8 * RSP as i32) as u32);
    c.i64_load(o);
    c.local_tee(rsp_local);
    for rg in sg.params() {
        let o = c.reg_base((r + 8 * rg as i32) as u32);
        c.i64_load(o);
    }
    c.local_get(0);
    c.call_indirect(body_ty, 0);
    for j in (0..res.len()).rev() {
        c.local_set(1 + j as u32);
    }
    for (j, &rg) in res.iter().enumerate() {
        let o = c.reg_base((r + 8 * rg as i32) as u32);
        c.local_get(1 + j as u32);
        c.i64_store(o);
    }
    let o = c.reg_base((r + 8 * RSP as i32) as u32);
    c.local_get(rsp_local);
    if sg.rsp != 0 {
        c.i64_const(sg.rsp);
        c.i64_add();
    }
    c.i64_store(o);
    for (n, &x) in cs.iter().enumerate() {
        let o = c.reg_base((r + 8 * x as i32) as u32);
        c.local_get(rsp_local + 1 + n as u32);
        c.i64_store(o);
    }
    let mut locals = vec![(total_i64, Ty::I64)];
    if tls {
        locals.push((1, Ty::I32));
        wasm::TLS_LOCAL.with(|x| x.set(u32::MAX));
    }
    module.add_func(
        FuncType {
            params: vec![Ty::I32],
            results: vec![],
        },
        Body { locals, code: c },
    )
}

/// Emits an O(1) hash-table dispatcher function.
/// - `with_mode = true`: `(va: i32, mode: i32) -> i32` (`mode=0` call, `mode=1` progress tick + call, `mode=2` query presence only).
/// - `with_mode = false`: `(va: i32) -> i32` (used for `ss_direct_seh_body`).
fn emit_dispatch_table(
    module: &mut Module,
    entries: &[(u64, DispatchTarget)],
    text_lo: u64,
    text_hi: u64,
    tick: Option<u32>,
    with_mode: bool,
) -> u32 {
    let ft = if with_mode {
        FuncType {
            params: vec![Ty::I32, Ty::I32],
            results: vec![Ty::I32],
        }
    } else {
        FuncType {
            params: vec![Ty::I32],
            results: vec![Ty::I32],
        }
    };
    if entries.is_empty() {
        let mut c = Code::new();
        c.i32_const(0);
        return module.add_func(
            ft,
            Body {
                locals: vec![],
                code: c,
            },
        );
    }
    let lo = entries.iter().map(|&(v, _)| v).fold(text_lo, u64::min);
    let hi = entries
        .iter()
        .map(|&(v, _)| v.saturating_add(1))
        .fold(text_hi, u64::max);
    let span = (hi - lo) as u32;
    let k = ((entries.len() as u32) / 2)
        .max(4)
        .next_power_of_two()
        .trailing_zeros()
        .clamp(2, 16);
    let m = 1usize << k;
    let slot_ty = module.type_index(ft.clone());
    let miss = {
        let mut c = Code::new();
        c.i32_const(0);
        module.add_func(
            ft.clone(),
            Body {
                locals: vec![],
                code: c,
            },
        )
    };
    let slot_of =
        |va: u64| -> usize { (((va as u32).wrapping_sub(lo as u32)).wrapping_mul(0x9E37_79B1) >> (32 - k)) as usize };
    let mut buckets: Vec<Vec<(u64, DispatchTarget)>> = vec![Vec::new(); m];
    for &(va, tgt) in entries {
        buckets[slot_of(va)].push((va, tgt));
    }
    let mut table: Vec<u32> = vec![miss; m];
    for (si, items) in buckets.iter().enumerate() {
        if items.is_empty() {
            continue;
        }
        let mut c = Code::new();
        for &(va, tgt) in items {
            c.local_get(0);
            c.i32_const(va as i32);
            c.i32_eq();
            c.if_();
            if with_mode {
                c.local_get(1);
                c.i32_const(2);
                c.i32_eq();
                c.if_();
                c.i32_const(1);
                c.return_();
                c.end();
                if let Some(tk) = tick {
                    c.local_get(1);
                    c.call(tk);
                }
            }
            match tgt {
                DispatchTarget::Direct(widx) => c.call(widx),
                DispatchTarget::Tramp { tramp, slot } => {
                    c.i32_const(slot as i32);
                    c.call(tramp);
                }
            }
            c.i32_const(1);
            c.return_();
            c.end();
        }
        c.i32_const(0);
        table[si] = module.add_func(
            ft.clone(),
            Body {
                locals: vec![],
                code: c,
            },
        );
    }
    let base = module.table_size.unwrap_or(0);
    module.table_size = Some(base + m as u32);
    module.elems.push((base, table));
    let mut c = Code::new();
    let off_loc = if with_mode { 2 } else { 1 };
    c.local_get(0);
    c.i32_const(lo as i32);
    c.i32_sub();
    c.local_tee(off_loc);
    c.i32_const(span as i32);
    c.i32_ge_u();
    c.if_();
    c.i32_const(0);
    c.return_();
    c.end();
    c.local_get(0);
    if with_mode {
        c.local_get(1);
    }
    c.local_get(off_loc);
    c.i32_const(0x9E37_79B1u32 as i32);
    c.i32_mul();
    c.i32_const((32 - k) as i32);
    c.i32_shr_u();
    if base != 0 {
        c.i32_const(base as i32);
        c.i32_add();
    }
    c.call_indirect(slot_ty, 0);
    module.add_func(
        ft,
        Body {
            locals: vec![(1, Ty::I32)],
            code: c,
        },
    )
}

/// Backward liveness of the registers of one function. Returns the registers live at entry, for each direct call or tail call the registers
/// live after it, and for each indirect call the registers live after it.
///
/// Two sets are kept. `s` is the strict liveness: a register is live when a later instruction reads the value that is in it now. `w` also
/// counts the argument registers (rcx, rdx, r8, r9) of an indirect call, which the unknown callee may or may not read: they have to be
/// passed on when they come from the caller (a forwarding wrapper), but they do not demand an output of a callee that modified them
/// (the value would be garbage) and they are not a value that lives across an indirect call. Entry parameters come from `w`; the demand on
/// callees and the check of values across indirect calls come from `s`.
fn liveness(
    f: &F,
    effs: &HashMap<u64, Eff>,
    sigs: &HashMap<u64, Sig>,
    pres: &HashMap<u64, u16>,
    noreturn: &HashSet<u64>,
    out_f: u16,
    skip: &HashSet<u64>,
) -> (u16, u16, Vec<(u64, u16)>, Vec<u16>) {
    let n = f.fun.blocks.len();
    let cfg = f.cfg.as_ref().unwrap();
    let mut in_s = vec![0u16; n];
    let mut in_w = vec![0u16; n];
    let mut calls: Vec<(u64, u16)> = Vec::new();
    let mut ind: Vec<u16> = Vec::new();
    let sig_of = |g: u64| {
        sigs.get(&g).copied().unwrap_or(Sig {
            inr: ALL_REGS,
            ins: ARG_REGS | (1 << RAX),
            out: VOLATILE,
            rsp: 0,
        })
    };
    let mod_of = |g: u64| !pres.get(&g).copied().unwrap_or(0) & ALL_REGS;
    let mut changed = true;
    while changed {
        changed = false;
        calls.clear();
        ind.clear();
        for &b in cfg.rpo.iter().rev() {
            let bl = &f.fun.blocks[b];
            let (mut s, mut w) = match &bl.term {
                ir::Term::Ret => (out_f, out_f),
                ir::Term::Tail(g) => {
                    let sg = sig_of(*g);
                    let vs = (out_f & !sg.out) | sg.ins;
                    let vw = (out_f & !sg.out) | sg.inr;
                    calls.push((*g, out_f));
                    if vs != in_s[b] || vw != in_w[b] {
                        in_s[b] = vs;
                        in_w[b] = vw;
                        changed = true;
                    }
                    continue;
                }
                ir::Term::TailImport(_) | ir::Term::TailIndirect => {
                    let tr = if matches!(bl.term, ir::Term::TailIndirect) {
                        effs[bl.insns.last().unwrap()].reads
                    } else {
                        0
                    };
                    let vs = (out_f & !(1 << RAX)) | tr;
                    let vw = vs
                        | ARG_REGS
                        | if INDIRECT_READS_RAX.with(|x| x.get()) {
                            1 << RAX
                        } else {
                            0
                        };
                    ind.push(0);
                    if vs != in_s[b] || vw != in_w[b] {
                        in_s[b] = vs;
                        in_w[b] = vw;
                        changed = true;
                    }
                    continue;
                }
                _ => bl
                    .succs
                    .iter()
                    .fold((0u16, 0u16), |a, &x| (a.0 | in_s[x], a.1 | in_w[x])),
            };
            for &va in bl.insns.iter().rev() {
                let i = f.fun.insn(va);
                if i.mnemonic() == iced_x86::Mnemonic::Call && ir::is_near(i) {
                    let g = i.near_branch_target();
                    let sg = sig_of(g);
                    if noreturn.contains(&g) {
                        s = sg.ins & ARG_REGS;
                        w = sg.inr & ARG_REGS;
                        continue;
                    }
                    calls.push((g, s));
                    s = (s & !sg.out) | sg.ins;
                    w = (w & !mod_of(g) & !sg.out) | sg.inr;
                    continue;
                }
                if i.mnemonic() == iced_x86::Mnemonic::Call {
                    ind.push(s);
                    let kill = (1 << RAX) | (1 << 10) | (1 << 11) | ARG_REGS;
                    s = (s & !kill) | effs[&va].reads;
                    w = (w & !kill)
                        | effs[&va].reads
                        | ARG_REGS
                        | if INDIRECT_READS_RAX.with(|x| x.get()) {
                            1 << RAX
                        } else {
                            0
                        };
                    continue;
                }
                let mut e = effs[&va];
                if skip.contains(&va) {
                    if i.mnemonic() == iced_x86::Mnemonic::Push {
                        e.reads = 0;
                    } else {
                        e.defs = 0;
                    }
                }
                s = (s & !e.defs) | e.reads;
                w = (w & !e.defs) | e.reads;
            }
            if s != in_s[b] || w != in_w[b] {
                in_s[b] = s;
                in_w[b] = w;
                changed = true;
            }
        }
    }
    (in_w[0], in_s[0], calls, ind)
}

pub fn native_len(data: &[u8]) -> usize {
    data.len()
}

/// High 64 bits of a 64x64-bit product (Hacker's Delight 8-2), unsigned or signed.
fn mulhu_body(signed: bool) -> Body {
    // params: 0 = a, 1 = b; locals: 2 alo, 3 ahi, 4 blo, 5 bhi, 6 t, 7 w1
    let mut c = Code::new();
    let m = 0xffff_ffffi64;
    c.local_get(0);
    c.i64_const(m);
    c.i64_and();
    c.local_set(2);
    c.local_get(0);
    c.i64_const(32);
    c.i64_shr_u();
    c.local_set(3);
    c.local_get(1);
    c.i64_const(m);
    c.i64_and();
    c.local_set(4);
    c.local_get(1);
    c.i64_const(32);
    c.i64_shr_u();
    c.local_set(5);
    // t = alo*blo
    c.local_get(2);
    c.local_get(4);
    c.i64_mul();
    c.local_set(6);
    // t = ahi*blo + (t >> 32)
    c.local_get(3);
    c.local_get(4);
    c.i64_mul();
    c.local_get(6);
    c.i64_const(32);
    c.i64_shr_u();
    c.i64_add();
    c.local_set(6);
    // w1 = t & m ; (w2 = t >> 32 stays in t)
    c.local_get(6);
    c.i64_const(m);
    c.i64_and();
    c.local_set(7);
    c.local_get(6);
    c.i64_const(32);
    c.i64_shr_u();
    c.local_set(6);
    // t3 = alo*bhi + w1
    c.local_get(2);
    c.local_get(5);
    c.i64_mul();
    c.local_get(7);
    c.i64_add();
    c.local_set(7);
    // hi = ahi*bhi + w2 + (t3 >> 32)
    c.local_get(3);
    c.local_get(5);
    c.i64_mul();
    c.local_get(6);
    c.i64_add();
    c.local_get(7);
    c.i64_const(32);
    c.i64_shr_u();
    c.i64_add();
    if signed {
        // hi - ((a >> 63) & b) - ((b >> 63) & a)
        c.local_get(0);
        c.i64_const(63);
        c.i64_shr_s();
        c.local_get(1);
        c.i64_and();
        c.i64_sub();
        c.local_get(1);
        c.i64_const(63);
        c.i64_shr_s();
        c.local_get(0);
        c.i64_and();
        c.i64_sub();
    }
    Body {
        locals: vec![(6, Ty::I64)],
        code: c,
    }
}

/// `divu128(hi, lo, d) -> q`: the quotient of the unsigned 128-bit `hi:lo` by `d` (`div r64`). Traps unless `hi < d` (d == 0 included),
/// which is exactly when the quotient fits 64 bits. Hacker's Delight divlu2: `d` is normalized, the quotient is made of two 32-bit digits,
/// each corrected at most twice.
fn divu128_body() -> Body {
    // params: 0 hi, 1 lo, 2 d; locals: 3 s, 4 vn1, 5 vn0, 6 un64, 7 un10, 8 un1, 9 un0, 10 q1, 11 rhat, 12 un21, 13 q0
    const B: i64 = 1 << 32;
    const M: i64 = 0xffff_ffff;
    let mut c = Code::new();
    c.local_get(0);
    c.local_get(2);
    c.i64_ge_u();
    c.if_();
    c.unreachable();
    c.end();
    c.local_get(0);
    c.i64_eqz();
    c.if_();
    c.local_get(1);
    c.local_get(2);
    c.i64_div_u();
    c.return_();
    c.end();
    c.local_get(2);
    c.i64_clz();
    c.local_set(3);
    c.local_get(2);
    c.local_get(3);
    c.i64_shl();
    c.local_set(2);
    c.local_get(2);
    c.i64_const(32);
    c.i64_shr_u();
    c.local_set(4);
    c.local_get(2);
    c.i64_const(M);
    c.i64_and();
    c.local_set(5);
    // un64 = hi << s | lo >> (64 - s); (lo >> 1) >> (63 - s) is that shift for every s, including 0
    c.local_get(0);
    c.local_get(3);
    c.i64_shl();
    c.local_get(1);
    c.i64_const(1);
    c.i64_shr_u();
    c.i64_const(63);
    c.local_get(3);
    c.i64_sub();
    c.i64_shr_u();
    c.i64_or();
    c.local_set(6);
    c.local_get(1);
    c.local_get(3);
    c.i64_shl();
    c.local_tee(7);
    c.i64_const(32);
    c.i64_shr_u();
    c.local_set(8);
    c.local_get(7);
    c.i64_const(M);
    c.i64_and();
    c.local_set(9);
    c.local_get(6);
    c.local_get(4);
    c.i64_div_u();
    c.local_set(10);
    c.local_get(6);
    c.local_get(10);
    c.local_get(4);
    c.i64_mul();
    c.i64_sub();
    c.local_set(11);
    // while (q >= b || q * vn0 > b * rhat + un) { q--; rhat += vn1; if (rhat >= b) break; }
    let correct = |c: &mut Code, q: u32, un: u32| {
        c.block();
        c.loop_();
        c.local_get(q);
        c.i64_const(B);
        c.i64_ge_u();
        c.local_get(q);
        c.local_get(5);
        c.i64_mul();
        c.local_get(11);
        c.i64_const(32);
        c.i64_shl();
        c.local_get(un);
        c.i64_add();
        c.i64_gt_u();
        c.i32_or();
        c.i32_eqz();
        c.br_if(1);
        c.local_get(q);
        c.i64_const(1);
        c.i64_sub();
        c.local_set(q);
        c.local_get(11);
        c.local_get(4);
        c.i64_add();
        c.local_tee(11);
        c.i64_const(B);
        c.i64_ge_u();
        c.br_if(1);
        c.br(0);
        c.end();
        c.end();
    };
    correct(&mut c, 10, 8);
    // un21 = un64 * b + un1 - q1 * d; q0 = un21 / vn1; rhat = un21 - q0 * vn1
    c.local_get(6);
    c.i64_const(32);
    c.i64_shl();
    c.local_get(8);
    c.i64_add();
    c.local_get(10);
    c.local_get(2);
    c.i64_mul();
    c.i64_sub();
    c.local_tee(12);
    c.local_get(4);
    c.i64_div_u();
    c.local_set(13);
    c.local_get(12);
    c.local_get(13);
    c.local_get(4);
    c.i64_mul();
    c.i64_sub();
    c.local_set(11);
    correct(&mut c, 13, 9);
    c.local_get(10);
    c.i64_const(32);
    c.i64_shl();
    c.local_get(13);
    c.i64_add();
    Body {
        locals: vec![(11, Ty::I64)],
        code: c,
    }
}

/// `divs128(hi, lo, d) -> q`: the quotient of the signed 128-bit `hi:lo` by `d` (`idiv r64`), truncated toward zero. Traps where #DE
/// does: `d` is 0, or the quotient is not in the i64 range. The magnitudes are divided by `divu128`.
fn divs128_body(divu: u32) -> Body {
    // params: 0 hi, 1 lo, 2 d; locals: 3 m (sign mask of hi), 4 dm (sign mask of d), 5 uh, 6 ul, 7 dmag, 8 qm, 9 qs (sign mask of q)
    let mut c = Code::new();
    // hi is the sign extension of lo: this is the 64-bit division (i64.div_s traps on d == 0 and on MIN / -1)
    c.local_get(0);
    c.local_get(1);
    c.i64_const(63);
    c.i64_shr_s();
    c.i64_eq();
    c.if_();
    c.local_get(1);
    c.local_get(2);
    c.i64_div_s();
    c.return_();
    c.end();
    c.local_get(0);
    c.i64_const(63);
    c.i64_shr_s();
    c.local_set(3);
    c.local_get(2);
    c.i64_const(63);
    c.i64_shr_s();
    c.local_set(4);
    // |hi:lo| = ((hi ^ m) : (lo ^ m)) - m; the carry out of the low half is (lo == 0) when m is -1
    c.local_get(0);
    c.local_get(3);
    c.i64_xor();
    c.local_get(1);
    c.i64_eqz();
    c.i64_extend_i32_u();
    c.local_get(3);
    c.i64_and();
    c.i64_add();
    c.local_set(5);
    c.local_get(1);
    c.local_get(3);
    c.i64_xor();
    c.local_get(3);
    c.i64_sub();
    c.local_set(6);
    c.local_get(2);
    c.local_get(4);
    c.i64_xor();
    c.local_get(4);
    c.i64_sub();
    c.local_set(7);
    c.local_get(5);
    c.local_get(6);
    c.local_get(7);
    c.call(divu);
    c.local_set(8);
    c.local_get(3);
    c.local_get(4);
    c.i64_xor();
    c.local_set(9);
    // |q| must be below 2^63, or equal to 2^63 when q is negative
    c.local_get(8);
    c.i64_const(i64::MIN);
    c.i64_gt_u();
    c.local_get(8);
    c.i64_const(i64::MIN);
    c.i64_eq();
    c.local_get(9);
    c.i64_eqz();
    c.i32_and();
    c.i32_or();
    c.if_();
    c.unreachable();
    c.end();
    c.local_get(8);
    c.local_get(9);
    c.i64_xor();
    c.local_get(9);
    c.i64_sub();
    Body {
        locals: vec![(7, Ty::I64)],
        code: c,
    }
}

/// XMM registers are v128 locals of the function and no XMM value crosses a function boundary: none may be live into the function or live
/// across a call (a float argument, a float result, a callee-saved xmm6..15 kept across a call). The C path keeps the XMM file in a global
/// (`X[]`), so those functions need the full interprocedural treatment (parameters/results of type v128 in the signatures) that the
/// prototype does not have.
fn xmm_check(f: &F, effs: &HashMap<u64, Eff>) -> Result<(), String> {
    let n = f.fun.blocks.len();
    let cfg = f.cfg.as_ref().unwrap();
    let mut live_in = vec![0u16; n];
    let mut changed = true;
    let mut bad: Option<String> = None;
    while changed {
        changed = false;
        for &b in cfg.rpo.iter().rev() {
            let bl = &f.fun.blocks[b];
            let mut live = bl.succs.iter().fold(0u16, |a, &x| a | live_in[x]);
            for &va in bl.insns.iter().rev() {
                let i = f.fun.insn(va);
                if i.mnemonic() == iced_x86::Mnemonic::Call && live != 0 {
                    bad = Some(format!("an XMM register is live across a call @ {va:#x}"));
                }
                let e = effs[&va];
                live = (live & !e.xd) | e.xr;
            }
            if live != live_in[b] {
                live_in[b] = live;
                changed = true;
            }
        }
    }
    if live_in[0] != 0 {
        return Err("an XMM register is live into the function".to_string());
    }
    match bad {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn liveness_opaque_tail_callee_uses_conservative_sig() {
        let blocks = vec![
            ir::Block {
                start: 0x1000,
                insns: vec![],
                term: ir::Term::Jmp(1),
                succs: vec![1],
            },
            ir::Block {
                start: 0x2000,
                insns: vec![],
                term: ir::Term::Tail(0x2000),
                succs: vec![],
            },
        ];
        let cfg = cfg::analyze(&blocks).unwrap();
        let f = F {
            fun: ir::Fun {
                entry: 0x1000,
                nodes: BTreeMap::new(),
                blocks,
                demoted: HashSet::new(),
            },
            cfg: Some(cfg),
            fl: None,
            err: None,
            callees: vec![],
            closed: false,
            direct: vec![],
            opaque: false,
        };
        let effs = HashMap::new();
        let sigs = HashMap::new();
        let pres = HashMap::new();
        let noreturn = HashSet::new();
        let skip = HashSet::new();
        let (in_w, in_s, calls, _) = liveness(&f, &effs, &sigs, &pres, &noreturn, 1 << RAX, &skip);
        assert_eq!(
            in_w, ALL_REGS,
            "weak liveness must spill all GPRs into an opaque tail callee"
        );
        assert_eq!(
            in_s,
            ARG_REGS | (1 << RAX),
            "strict liveness must demand Win64 arg regs + rax"
        );
        assert_eq!(calls, vec![(0x2000, 1 << RAX)]);
    }

    const IMAGE_BASE: u64 = 0x40_0000;

    fn w16(b: &mut [u8], o: usize, v: u16) {
        b[o..o + 2].copy_from_slice(&v.to_le_bytes());
    }
    fn w32(b: &mut [u8], o: usize, v: u32) {
        b[o..o + 4].copy_from_slice(&v.to_le_bytes());
    }
    fn w64(b: &mut [u8], o: usize, v: u64) {
        b[o..o + 8].copy_from_slice(&v.to_le_bytes());
    }

    /// A PE32+ whose `.pdata` (RVA 0x2000) has four RUNTIME_FUNCTIONs and their UNWIND_INFOs (RVA 0x2100 to 0x2194).
    /// The entry at 0x1020 is chained to the one at 0x1000 (UNW_FLAG_CHAININFO at 0x2140). The entry at 0x1060 is
    /// chained to the one at 0x1040 through an UNWIND_INFO whose only code (UWOP 7) does not decode.
    fn saved_gprs_pe() -> Vec<u8> {
        let mut b = vec![0u8; 0xc00];
        let (lf, opt) = (0x80usize, 0x80 + 24);
        let sec = opt + 240;
        w16(&mut b, 0, 0x5a4d);
        w32(&mut b, 0x3c, lf as u32);
        w32(&mut b, lf, 0x4550);
        let f = lf + 4;
        w16(&mut b, f, 0x8664);
        w16(&mut b, f + 2, 2);
        w16(&mut b, f + 16, 240);
        w16(&mut b, f + 18, 0x2022);
        w16(&mut b, opt, 0x20b);
        w32(&mut b, opt + 16, 0x1000);
        w64(&mut b, opt + 24, IMAGE_BASE);
        w32(&mut b, opt + 32, 0x1000);
        w32(&mut b, opt + 36, 0x200);
        w32(&mut b, opt + 56, 0x3000);
        w32(&mut b, opt + 60, 0x400);
        w16(&mut b, opt + 68, 3);
        w32(&mut b, opt + 108, 16);
        w32(&mut b, opt + 112 + 3 * 8, 0x2000);
        w32(&mut b, opt + 112 + 3 * 8 + 4, 48);
        let mut section = |i: usize, name: &[u8], vs: u32, rva: u32, rs: u32, rp: u32, ch: u32| {
            let s = sec + 40 * i;
            b[s..s + name.len()].copy_from_slice(name);
            w32(&mut b, s + 8, vs);
            w32(&mut b, s + 12, rva);
            w32(&mut b, s + 16, rs);
            w32(&mut b, s + 20, rp);
            w32(&mut b, s + 36, ch);
        };
        section(0, b".text", 0x400, 0x1000, 0x400, 0x400, 0x60000020);
        section(1, b".pdata", 0x200, 0x2000, 0x400, 0x800, 0x40000040);
        let entries: [[u32; 3]; 4] = [
            [0x1000, 0x1010, 0x2100],
            [0x1020, 0x1030, 0x2140],
            [0x1040, 0x1060, 0x2160],
            [0x1060, 0x1070, 0x2180],
        ];
        for (i, rf) in entries.iter().enumerate() {
            for (k, v) in rf.iter().enumerate() {
                w32(&mut b, 0x800 + 12 * i + 4 * k, *v);
            }
        }
        // UNWIND_INFO of 0x1000: PUSH rbp, SAVE_NONVOL rbx, SAVE_NONVOL_FAR r12, SAVE_XMM128 xmm6
        b[0x900..0x914].copy_from_slice(&[
            1, 0x12, 8, 0, //
            0x12, 0x68, 0x02, 0x00, //
            0x0e, 0xc5, 0x00, 0x01, 0x00, 0x00, //
            0x08, 0x34, 0x04, 0x00, //
            0x02, 0x50,
        ]);
        // UNWIND_INFO of 0x1020 (chained): PUSH r14, then the RUNTIME_FUNCTION of 0x1000
        b[0x940..0x948].copy_from_slice(&[0x21, 0, 1, 0, 0x04, 0xe0, 0, 0]);
        w32(&mut b, 0x948, 0x1000);
        w32(&mut b, 0x94c, 0x1010);
        w32(&mut b, 0x950, 0x2100);
        // UNWIND_INFO of 0x1040: SAVE_XMM128_FAR xmm7, SAVE_NONVOL r15, PUSH rsi, ALLOC_LARGE 0x100
        b[0x960..0x974].copy_from_slice(&[
            1, 0x0c, 8, 0, //
            0x0c, 0x01, 0x20, 0x00, //
            0x06, 0x79, 0x00, 0x02, 0x00, 0x00, //
            0x03, 0xf4, 0x02, 0x00, //
            0x01, 0x60,
        ]);
        // UNWIND_INFO of 0x1060 (chained): UWOP 7 (does not decode), then the RUNTIME_FUNCTION of 0x1040
        b[0x980..0x988].copy_from_slice(&[0x21, 0, 1, 0, 0x02, 0x07, 0, 0]);
        w32(&mut b, 0x988, 0x1040);
        w32(&mut b, 0x98c, 0x1060);
        w32(&mut b, 0x990, 0x2160);
        b
    }

    #[test]
    fn pdata_saved_gprs_collects_push_and_save_codes_along_the_chains() {
        let data = saved_gprs_pe();
        let pe = Pe::parse(&data).unwrap();
        let want: HashMap<u64, u16> = [
            // rbp, rbx, r12 (PUSH, SAVE_NONVOL, SAVE_NONVOL_FAR) and r14 (in the chained part); xmm6 is not a GPR
            (IMAGE_BASE + 0x1000, 0x5028),
            (IMAGE_BASE + 0x1020, 0x5028),
            // rsi (PUSH) and r15 (SAVE_NONVOL); xmm7 and ALLOC_LARGE are not saved GPRs
            (IMAGE_BASE + 0x1040, 0x8040),
            // the chained entry's own code does not decode, so only the chain's mask remains
            (IMAGE_BASE + 0x1060, 0x8040),
        ]
        .into_iter()
        .collect();
        assert_eq!(pdata_saved_gprs(&pe), want);
    }

    /// A PE32+ with one function [0x1000, 0x1010) (`.pdata` at RVA 0x2000, file 0x800) whose UNWIND_INFO (RVA 0x2100) names the handler
    /// 0x1800 and has one `__except (EXECUTE_HANDLER)` scope [0x1000, 0x1008) with the landing 0x1004.
    fn landing_pe() -> Vec<u8> {
        let mut b = vec![0u8; 0xc00];
        let (lf, opt) = (0x80usize, 0x80 + 24);
        let sec = opt + 240;
        w16(&mut b, 0, 0x5a4d);
        w32(&mut b, 0x3c, lf as u32);
        w32(&mut b, lf, 0x4550);
        let f = lf + 4;
        w16(&mut b, f, 0x8664);
        w16(&mut b, f + 2, 2);
        w16(&mut b, f + 16, 240);
        w16(&mut b, f + 18, 0x2022);
        w16(&mut b, opt, 0x20b);
        w32(&mut b, opt + 16, 0x1000);
        w64(&mut b, opt + 24, IMAGE_BASE);
        w32(&mut b, opt + 32, 0x1000);
        w32(&mut b, opt + 36, 0x200);
        w32(&mut b, opt + 56, 0x3000);
        w32(&mut b, opt + 60, 0x400);
        w16(&mut b, opt + 68, 3);
        w32(&mut b, opt + 108, 16);
        w32(&mut b, opt + 112 + 3 * 8, 0x2000);
        w32(&mut b, opt + 112 + 3 * 8 + 4, 12);
        b[sec..sec + 5].copy_from_slice(b".text");
        w32(&mut b, sec + 8, 0x400);
        w32(&mut b, sec + 12, 0x1000);
        w32(&mut b, sec + 16, 0x400);
        w32(&mut b, sec + 20, 0x400);
        w32(&mut b, sec + 36, 0x6000_0020);
        b[sec + 40..sec + 46].copy_from_slice(b".pdata");
        w32(&mut b, sec + 48, 0x200);
        w32(&mut b, sec + 52, 0x2000);
        w32(&mut b, sec + 56, 0x400);
        w32(&mut b, sec + 60, 0x800);
        w32(&mut b, sec + 76, 0x4000_0040);
        w32(&mut b, 0x800, 0x1000);
        w32(&mut b, 0x804, 0x1010);
        w32(&mut b, 0x808, 0x2100);
        b[0x900] = 0x09;
        w32(&mut b, 0x904, 0x1800);
        w32(&mut b, 0x908, 1);
        for (j, v) in [0x1000u32, 0x1008, 1, 0x1004].into_iter().enumerate() {
            w32(&mut b, 0x90c + 4 * j, v);
        }
        b
    }

    /// Automatic detection gives a direct module its landings, but a separate module none: it has no SEH body route, so
    /// its landing function stays on the direct path (see `seh_landings_of`).
    #[test]
    fn a_separate_module_gets_no_except_landings_and_a_direct_module_does() {
        let data = landing_pe();
        let pe = Pe::parse(&data).unwrap();
        let direct = seh_landings_of(&pe, &Config::default()).unwrap();
        assert_eq!(direct.by_func[&(IMAGE_BASE + 0x1000)], vec![IMAGE_BASE + 0x1004]);
        let separate = Config {
            xmod_dispatch: true,
            ..Config::default()
        };
        assert!(seh_landings_of(&pe, &separate).unwrap().by_func.is_empty());
    }
}
