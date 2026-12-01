//! Parsers for module annotations previously handled by fe-lift:
//! `--hook-points`, `--hle-entries`, `--swap-entries`, `--site-overrides`, `--prune-list`.

use ss_pe::Pe;
use std::collections::BTreeSet;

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
        let rva = pe.va_to_rva(va).map_err(|e| format!("hook {va:#x}: {e}"))?;
        let sec = pe
            .sections
            .iter()
            .find(|s| {
                rva >= s.virtual_address
                    && rva < s.virtual_address.saturating_add(s.virtual_size.max(s.size_of_raw_data))
            })
            .ok_or_else(|| format!("hook {va:#x}: not in any section"))?;
        let ch = sec.characteristics;
        if (ch & (SCN_EXECUTE | SCN_READ | SCN_WRITE)) != (SCN_EXECUTE | SCN_READ) {
            return Err(format!("hook {va:#x}: section characteristics {ch:#x} not RX"));
        }
        let code = pe
            .slice_at_rva(rva, HOOK_LEN)
            .map_err(|e| format!("hook {va:#x}: {e}"))?;
        if code[0] == 0xe9 {
            return Err(format!("hook {va:#x} already starts with 0xe9"));
        }
        let mut orig5 = 0u64;
        for (k, &b) in code.iter().take(HOOK_LEN).enumerate() {
            orig5 |= (b as u64) << (8 * k);
        }
        out.push(HookPoint {
            va,
            orig5,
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
