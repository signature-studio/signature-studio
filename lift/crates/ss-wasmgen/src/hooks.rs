//! Parsers for module annotations previously handled by fe-lift:
//! `--hook-points`, `--hle-entries`, `--swap-entries`, `--site-overrides`, `--prune-list`.

use iced_x86::{Decoder, DecoderOptions, Mnemonic, OpKind};
use ss_pe::{ImportSymbol, Pe};
use std::collections::{BTreeSet, HashSet};

pub const HOOK_LEN: usize = 5;
const SCN_EXECUTE: u32 = 0x2000_0000;
const SCN_READ: u32 = 0x4000_0000;
const SCN_WRITE: u32 = 0x8000_0000;
pub const PAGE_EXECUTE_READ: u32 = 0x20;

const REGS: [&str; 16] = [
    "rax", "rcx", "rdx", "rbx", "rsp", "rbp", "rsi", "rdi", "r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HookPoint {
    pub va: u64,
    pub orig5: u64,
    pub prot: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SiteOverride {
    pub va: u64,
    pub reg: usize,
    pub disp: i64,
    pub expect: u32,
    pub new: u32,
}

#[derive(Debug, Default, Clone)]
pub struct PruneList {
    pub pruned: BTreeSet<u64>,
    pub unresolved: BTreeSet<u64>,
}

fn parse_hex(s: &str) -> Result<u64, String> {
    let h = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")).unwrap_or(s);
    u64::from_str_radix(h, 16).map_err(|e| format!("bad hex {s:?}: {e}"))
}

fn parse_addr(s: &str, image_base: u64) -> Result<u64, String> {
    if let Some(r) = s.strip_prefix("rva:") {
        Ok(image_base.wrapping_add(parse_hex(r.trim())?))
    } else {
        parse_hex(s)
    }
}

fn valid_ident(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Parses `--hook-points FILE` and reads the original 5 bytes + section protection from `pe`.
pub fn parse_hook_points(text: &str, pe: &Pe<'_>) -> Result<Vec<HookPoint>, String> {
    let mut vas = Vec::new();
    for (n, raw) in text.lines().enumerate() {
        let line = raw.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let va = parse_addr(line, pe.optional.image_base).map_err(|e| format!("hook line {}: {e}", n + 1))?;
        vas.push(va);
    }
    vas.sort_unstable();
    vas.dedup();
    let mut out = Vec::with_capacity(vas.len());
    for va in vas {
        let code = code_at(pe, va)?;
        if code[0] == 0xe9 {
            return Err(format!("hook {va:#x} already starts with 0xe9"));
        }
        out.push(HookPoint {
            va,
            orig5: orig5_of(code),
            prot: PAGE_EXECUTE_READ,
        });
    }
    for w in out.windows(2) {
        if w[1].va - w[0].va < HOOK_LEN as u64 {
            return Err(format!("hook points {:#x} and {:#x} overlap", w[0].va, w[1].va));
        }
    }
    Ok(out)
}

/// The hook configuration of a module, as far as it decides which of its entries carry the entry guard (Issue #3365).
#[derive(Debug, Clone, Copy)]
pub struct GuardMode<'a> {
    /// The module is hybrid with C imports (`--hybrid-r` and `--c-imports`): the guard calls `ss_hook_target`.
    pub hybrid: bool,
    /// `--interp-fallback`: every entry that is not lifted gets an interpreter stub.
    pub interp_fallback: bool,
    /// `--hybrid-only` list: without the fallback, only the listed functions are lifted.
    pub hybrid_only: Option<&'a HashSet<u64>>,
}

/// The mode of a module of the engine build (`lift/harness/hyb/hybrid.cmd`: `--interp-fallback`, no list). `hybrid` is whether its row is in
/// plugins/hyb-args.tsv (`--hybrid-rows` of gen-tables): ss-wasmgen hybrid compiles those rows with the hybrid arguments of h.args (`--hybrid-r`,
/// `--c-imports`), the other modules without hybrid mode.
pub fn engine_mode(hybrid: bool) -> GuardMode<'static> {
    GuardMode {
        hybrid,
        interp_fallback: true,
        hybrid_only: None,
    }
}

/// Issue #3365: the generic hook candidates of `pe` for a module in `mode`. `explicit` is the VAs of its hook points (empty without `--hook-points`).
/// A candidate is a function start of `.pdata` (`ss_decode::pdata_seeds`) that is not an explicit hook point and that the module generates with its
/// entry guard. It is left out, without an error, when its first byte is 0xe9, when its 5 bytes are not readable code (`code_at`), when the next hook
/// point (explicit or candidate) lies within its 5 bytes, when the explicit hook point before it does, or when the module does not generate it: without
/// the interpreter fallback, the start must be in `--hybrid-only` and decode. A module without hybrid mode has no candidates. A pruned start
/// (`--prune-list`) is no exclusion: compile makes its prune stub with the guard even when no kept code reaches it (Issue #3428). The table of
/// `ss_hook_register` (gen-tables, `engine_mode`) and the candidates that `compile` gets (`Config::guard_mode`) are both made here.
pub fn generic_hook_candidates(pe: &Pe<'_>, explicit: &[u64], mode: GuardMode<'_>) -> Result<Vec<HookPoint>, String> {
    if !mode.hybrid {
        return Ok(Vec::new());
    }
    let starts = ss_decode::pdata_seeds(pe)?;
    Ok(candidates_among(pe, &starts, &starts, explicit, mode))
}

/// Issue #3490: the hook candidates of the `.pdata` starts that call VirtualProtect (`virtual_protect_callers`), with the exclusions of
/// `generic_hook_candidates`. The rule reads the import table and `.pdata` only: no DLL name, RVA or flag. Every candidate of it is a candidate
/// of `generic_hook_candidates`, since its starts are `.pdata` starts.
pub fn virtual_protect_candidates(
    pe: &Pe<'_>,
    explicit: &[u64],
    mode: GuardMode<'_>,
) -> Result<Vec<HookPoint>, String> {
    if !mode.hybrid {
        return Ok(Vec::new());
    }
    let starts = ss_decode::pdata_seeds(pe)?;
    let callers = virtual_protect_callers(pe, &starts)?;
    Ok(candidates_among(pe, &callers, &starts, explicit, mode))
}

/// The candidates among `population` (ascending function starts). `starts` are all the `.pdata` starts: the next start that a hook may overlap is
/// any of them, not only a candidate.
fn candidates_among(
    pe: &Pe<'_>,
    population: &[u64],
    starts: &[u64],
    explicit: &[u64],
    mode: GuardMode<'_>,
) -> Vec<HookPoint> {
    let explicit: BTreeSet<u64> = explicit.iter().copied().collect();
    let all: BTreeSet<u64> = starts.iter().copied().chain(explicit.iter().copied()).collect();
    let mut out = Vec::new();
    for &va in population {
        if explicit.contains(&va) {
            continue;
        }
        let next_overlaps = all.range(va + 1..).next().is_some_and(|&n| n - va < HOOK_LEN as u64);
        let prev_explicit_overlaps = explicit
            .range(..va)
            .next_back()
            .is_some_and(|&e| va - e < HOOK_LEN as u64);
        if next_overlaps || prev_explicit_overlaps {
            continue;
        }
        let Ok(code) = code_at(pe, va) else { continue };
        if code[0] == 0xe9 {
            continue;
        }
        if !mode.interp_fallback && !(mode.hybrid_only.is_none_or(|l| l.contains(&va)) && decodes_at(pe, va)) {
            continue;
        }
        out.push(HookPoint {
            va,
            orig5: orig5_of(code),
            prot: PAGE_EXECUTE_READ,
        });
    }
    out
}

/// The `starts` whose `.pdata` body calls VirtualProtect (Issue #3490): a `call` or a `jmp` whose memory operand is RIP-relative and is the IAT slot
/// of an import named VirtualProtect, in the static or the delay-load import table, whatever DLL it comes from. The body of a start is the range of
/// its RUNTIME_FUNCTION; a chained entry is no start and is not scanned. A body that cannot be read is left out, as in `generic_hook_candidates`.
fn virtual_protect_callers(pe: &Pe<'_>, starts: &[u64]) -> Result<Vec<u64>, String> {
    let mut imports = pe.imports().map_err(|e| format!("imports: {e}"))?;
    imports.extend(pe.delay_imports().map_err(|e| format!("delay imports: {e}"))?);
    let slots: HashSet<u64> = imports
        .iter()
        .flat_map(|imp| &imp.entries)
        .filter(|e| matches!(&e.symbol, ImportSymbol::Name { name, .. } if name == "VirtualProtect"))
        .map(|e| e.iat_va)
        .collect();
    if slots.is_empty() {
        return Ok(Vec::new());
    }
    let starts: HashSet<u64> = starts.iter().copied().collect();
    let mut out = BTreeSet::new();
    for f in pe.function_table().map_err(|e| format!("pdata: {e}"))? {
        if f.is_chained() {
            continue;
        }
        let va = pe.rva_to_va(f.function.begin_rva);
        if !starts.contains(&va) {
            continue;
        }
        let len = f.function.end_rva.saturating_sub(f.function.begin_rva) as usize;
        let Ok(body) = pe.slice_at_rva(f.function.begin_rva, len) else {
            continue;
        };
        if calls_through(body, va, &slots) {
            out.insert(va);
        }
    }
    Ok(out.into_iter().collect())
}

/// Whether the code `body` at `va` has a `call` or a `jmp` through one of the IAT `slots`.
fn calls_through(body: &[u8], va: u64, slots: &HashSet<u64>) -> bool {
    let mut dec = Decoder::with_ip(64, body, va, DecoderOptions::NONE);
    while dec.can_decode() {
        let ins = dec.decode();
        if matches!(ins.mnemonic(), Mnemonic::Call | Mnemonic::Jmp)
            && ins.op_kind(0) == OpKind::Memory
            && ins.is_ip_rel_memory_operand()
            && slots.contains(&ins.ip_rel_memory_address())
        {
            return true;
        }
    }
    false
}

/// Whether the instruction at `va` is valid in 64-bit mode. Up to 15 bytes are read, since an instruction can be longer than the 5 bytes of a hook.
fn decodes_at(pe: &Pe<'_>, va: u64) -> bool {
    let long = pe.va_to_rva(va).ok().and_then(|rva| pe.slice_at_rva(rva, 15).ok());
    let Some(code) = long.or_else(|| code_at(pe, va).ok()) else {
        return false;
    };
    !Decoder::with_ip(64, code, va, DecoderOptions::NONE)
        .decode()
        .is_invalid()
}

/// The first 5 bytes of the code at `va`: the bytes that a hook point replaces. The address must lie in a section that is executable and readable, not writable.
fn code_at<'a>(pe: &Pe<'a>, va: u64) -> Result<&'a [u8], String> {
    let rva = pe.va_to_rva(va).map_err(|e| format!("hook {va:#x}: {e}"))?;
    let sec = pe
        .sections
        .iter()
        .find(|s| {
            rva >= s.virtual_address && rva < s.virtual_address.saturating_add(s.virtual_size.max(s.size_of_raw_data))
        })
        .ok_or_else(|| format!("hook {va:#x}: not in any section"))?;
    let ch = sec.characteristics;
    if (ch & (SCN_EXECUTE | SCN_READ | SCN_WRITE)) != (SCN_EXECUTE | SCN_READ) {
        return Err(format!("hook {va:#x}: section characteristics {ch:#x} not RX"));
    }
    pe.slice_at_rva(rva, HOOK_LEN).map_err(|e| format!("hook {va:#x}: {e}"))
}

fn orig5_of(code: &[u8]) -> u64 {
    let mut orig5 = 0u64;
    for (k, &b) in code.iter().take(HOOK_LEN).enumerate() {
        orig5 |= (b as u64) << (8 * k);
    }
    orig5
}

/// Parses `--swap-entries FILE` or `--hle-entries FILE`: `ADDR NAME`.
pub fn parse_named_entries(text: &str, image_base: u64) -> Result<Vec<(u64, String)>, String> {
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    for (n, raw) in text.lines().enumerate() {
        let line = raw.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() != 2 {
            return Err(format!("line {}: expected `ADDR NAME`, got {line:?}", n + 1));
        }
        let va = parse_addr(f[0], image_base).map_err(|e| format!("line {}: {e}", n + 1))?;
        if !valid_ident(f[1]) {
            return Err(format!("line {}: bad name {:?}", n + 1, f[1]));
        }
        if !seen.insert(va) {
            return Err(format!("line {}: duplicate entry {va:#x}", n + 1));
        }
        out.push((va, f[1].to_string()));
    }
    Ok(out)
}

/// Parses `--site-overrides FILE`: `ADDR store32 REG[+DISP|-DISP] EXPECT NEW`.
pub fn parse_site_overrides(text: &str, image_base: u64) -> Result<Vec<SiteOverride>, String> {
    let mut out = Vec::new();
    for (n, raw) in text.lines().enumerate() {
        let line = raw.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() != 5 || f[1] != "store32" {
            return Err(format!(
                "override line {}: expected `ADDR store32 REG[+/-DISP] EXPECT NEW`",
                n + 1
            ));
        }
        let va = parse_addr(f[0], image_base).map_err(|e| format!("override line {}: {e}", n + 1))?;
        let (rname, disp) = match f[2].find(['+', '-']) {
            None => (f[2], 0i64),
            Some(k) => {
                let d = i64::try_from(parse_hex(&f[2][k + 1..]).map_err(|e| format!("override line {}: {e}", n + 1))?)
                    .map_err(|_| format!("override line {}: disp overflow", n + 1))?;
                (&f[2][..k], if f[2].as_bytes()[k] == b'-' { -d } else { d })
            }
        };
        let reg = REGS
            .iter()
            .position(|&r| r == rname)
            .ok_or_else(|| format!("override line {}: unknown reg {rname:?}", n + 1))?;
        let expect = u32::try_from(parse_hex(f[3]).map_err(|e| format!("override line {}: {e}", n + 1))?)
            .map_err(|_| "expect > u32")?;
        let new = u32::try_from(parse_hex(f[4]).map_err(|e| format!("override line {}: {e}", n + 1))?)
            .map_err(|_| "new > u32")?;
        out.push(SiteOverride {
            va,
            reg,
            disp,
            expect,
            new,
        });
    }
    Ok(out)
}

/// Parses `--prune-list FILE`: TSV `va [class ...]`; class `U` goes to `unresolved`, all others to `pruned`.
pub fn parse_prune_list(text: &str, image_base: u64) -> Result<PruneList, String> {
    let mut out = PruneList::default();
    for (n, raw) in text.lines().enumerate() {
        let line = raw.split('#').next().unwrap_or("").trim();
        if line.is_empty() || line.starts_with("va\t") || line == "va" {
            continue;
        }
        let f: Vec<&str> = line.split_whitespace().collect();
        let va = parse_addr(f[0], image_base).map_err(|e| format!("prune line {}: {e}", n + 1))?;
        let cls = f.get(1).copied().unwrap_or("-");
        if cls == "U" {
            out.unresolved.insert(va);
        } else {
            out.pruned.insert(va);
        }
    }
    Ok(out)
}
