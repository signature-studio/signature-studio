//! Memory-safe, thread-safe Win32 Virtual Registry Hive and OPFS HKCU/User-File Journal.
//!
//! Complete drop-in replacement for `lift/runtime/ss_reg.c` (1,260 lines of manual C):
//! - Arena-indexed tree (`Vec<Option<KeyNode>>`) eliminates all raw pointer trees,
//!   `realloc` invalidation, `memmove` UB, and memory leaks.
//! - Serialized with a real `pthread_mutex_t` across concurrent FL Studio threads.
//! - Bounds-checked journal encoder/decoder with `checked_add` guarantees corrupt or
//!   truncated OPFS `hkcu.log` payloads never overflow, panic, or read OOB.
//! - 100% binary-compatible with `app/src/engine/regstore.ts`, `reg-journal.ts`, `recent.ts`,
//!   `lift/harness/reg_seed.h`, and all Win32 Advapi32 callers.

use alloc::vec::Vec;
#[cfg(not(test))]
use core::fmt::Write as _;

use crate::abi::{w_eq_ignore_ascii_case, ByteFmt};
#[cfg(not(test))]
use crate::abi::{
    SS_W32_ERR_ACCESS_DENIED, SS_W32_ERR_BAD_PATHNAME, SS_W32_ERR_FILE_NOT_FOUND, SS_W32_ERR_INVALID_HANDLE,
    SS_W32_ERR_INVALID_PARAMETER, SS_W32_ERR_MORE_DATA, SS_W32_ERR_NOACCESS, SS_W32_ERR_NO_MORE_ITEMS,
    SS_W32_ERR_SUCCESS,
};

pub const SS_REG_KEY_BASE: u64 = 0x7FFA_2000_0000;
pub const SS_HANDLE_REGION_SIZE: u64 = 0x1000_0000;
pub const SS_VFS_CLOCK_START: u64 = 132_539_328_000_000_000;

pub const SS_REG_NONE: u32 = 0;
pub const SS_REG_SZ: u32 = 1;
pub const SS_REG_EXPAND_SZ: u32 = 2;
pub const SS_REG_BINARY: u32 = 3;
pub const SS_REG_DWORD: u32 = 4;
pub const SS_REG_MULTI_SZ: u32 = 7;
pub const SS_REG_QWORD: u32 = 11;

pub const SS_KEY_QUERY_VALUE: u32 = 0x1;
pub const SS_KEY_SET_VALUE: u32 = 0x2;
pub const SS_KEY_ENUMERATE_SUB_KEYS: u32 = 0x8;
pub const SS_KEY_WOW64_64KEY: u32 = 0x0000_0100;
pub const SS_KEY_WOW64_32KEY: u32 = 0x0000_0200;

pub const KEY_NAME_MAX: usize = 255;
pub const VALUE_NAME_MAX: usize = 16_383;
pub const VALUE_DATA_MAX: usize = 1024 * 1024;
pub const CREATE_LEVELS_MAX: usize = 32;
pub const TREE_DEPTH_MAX: usize = 512;

pub const REG_OP_KEY: u8 = 1;
pub const REG_OP_VALUE: u8 = 2;
pub const REG_OP_DEL_VALUE: u8 = 3;
pub const REG_OP_DEL_KEY: u8 = 4;
pub const REG_OP_FILE_PUT: u8 = 5;
pub const REG_OP_FILE_DEL: u8 = 6;
pub const REG_OP_DIR_MAKE: u8 = 7;

const ROOT_LOW: [u32; 5] = [
    0x8000_0000, // HKCR
    0x8000_0001, // HKCU
    0x8000_0002, // HKLM
    0x8000_0003, // HKU
    0x8000_0005, // HKCC
];
const ROOT_NAMES: [&str; 5] = ["HKCR", "HKCU", "HKLM", "HKU", "HKCC"];

pub const ROOT_HKCR: usize = 0;
pub const ROOT_HKCU: usize = 1;
pub const ROOT_HKLM: usize = 2;
pub const ROOT_HKU: usize = 3;
pub const ROOT_HKCC: usize = 4;

pub type KeyId = usize;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RegValue {
    pub name: Vec<u16>,
    pub val_type: u32,
    pub data: Vec<u8>,
}

// All registry payloads are private except the locale tag read by the language regression probe.
fn trace_language(b: &mut ByteFmt, name: &[u16], v: &RegValue) {
    let label = b"Program language";
    if v.val_type != SS_REG_SZ
        || name.len() != label.len()
        || !name
            .iter()
            .zip(label)
            .all(|(&w, c)| u8::try_from(w).is_ok_and(|b| b.eq_ignore_ascii_case(c)))
    {
        return;
    }
    let Some(tag) = v.data.strip_suffix(&[0, 0]) else {
        return;
    };
    let (chars, rest) = tag.as_chunks::<2>();
    if !(2..=8).contains(&chars.len()) || !rest.is_empty() {
        return;
    }
    if chars
        .iter()
        .any(|&[c, hi]| hi != 0 || !(c.is_ascii_alphabetic() || c == b'-'))
    {
        return;
    }
    b.push_str(" value=\"");
    for &[c, _] in chars {
        b.push_byte(c);
    }
    b.push_str("?\"");
}

#[derive(Clone, Debug)]
pub struct KeyNode {
    pub name: Vec<u16>,
    pub parent: Option<KeyId>,
    pub kids: Vec<KeyId>,
    pub vals: Vec<RegValue>,
    pub opens: u32,
    pub depth: u32,
    pub wt: u64,
}

#[derive(Clone, Copy, Debug)]
struct HandleEntry {
    used: bool,
    key: KeyId,
    access: u32,
}

/// Decoded OPFS journal record (matching `app/src/engine/reg-journal.ts` & `regstore.ts`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JournalRecord {
    pub op: u8,
    pub key: Vec<u16>,
    pub name: Vec<u16>,
    pub val_type: u32,
    pub data: Vec<u8>,
}

/// Encodes one journal record into the exact little-endian wire format read by `regstore.ts`.
pub fn encode_journal_record(op: u8, key: &[u16], name: &[u16], val_type: u32, data: &[u8]) -> Vec<u8> {
    let has_data = op == REG_OP_VALUE || op == REG_OP_FILE_PUT;
    let dlen = if has_data { data.len() } else { 0 };
    let kbytes = key.len() * 2;
    let nbytes = name.len() * 2;
    let total = 1usize
        .saturating_add(4)
        .saturating_add(kbytes)
        .saturating_add(4)
        .saturating_add(nbytes)
        .saturating_add(8)
        .saturating_add(dlen);
    let mut b = Vec::with_capacity(total);
    b.push(op);
    b.extend_from_slice(&(kbytes as u32).to_le_bytes());
    for &u in key {
        b.extend_from_slice(&u.to_le_bytes());
    }
    b.extend_from_slice(&(nbytes as u32).to_le_bytes());
    for &u in name {
        b.extend_from_slice(&u.to_le_bytes());
    }
    b.extend_from_slice(&val_type.to_le_bytes());
    b.extend_from_slice(&(dlen as u32).to_le_bytes());
    if has_data && !data.is_empty() {
        b.extend_from_slice(data);
    }
    b
}

/// Bounds-checked decoder for a stream of OPFS journal records.
/// Any truncated header, odd UTF-16 byte count, length running past `buf`, or unknown op
/// cleanly terminates decoding without panic, overflow, or OOB read.
pub fn decode_journal_records(buf: &[u8]) -> Vec<JournalRecord> {
    let mut out = Vec::new();
    let mut at = 0usize;
    while at < buf.len() {
        let op = buf[at];
        let mut p = at + 1;

        let Some(kl_bytes) = buf.get(p..p + 4) else { break };
        let kl = u32::from_le_bytes([kl_bytes[0], kl_bytes[1], kl_bytes[2], kl_bytes[3]]) as usize;
        p += 4;
        if !kl.is_multiple_of(2) || kl > buf.len().saturating_sub(p) {
            break;
        }
        let kp = &buf[p..p + kl];
        p += kl;

        let Some(nl_bytes) = buf.get(p..p + 4) else { break };
        let nl = u32::from_le_bytes([nl_bytes[0], nl_bytes[1], nl_bytes[2], nl_bytes[3]]) as usize;
        p += 4;
        if !nl.is_multiple_of(2) || nl > buf.len().saturating_sub(p) {
            break;
        }
        let np = &buf[p..p + nl];
        p += nl;

        let Some(td_bytes) = buf.get(p..p + 8) else { break };
        let val_type = u32::from_le_bytes([td_bytes[0], td_bytes[1], td_bytes[2], td_bytes[3]]);
        let dl = u32::from_le_bytes([td_bytes[4], td_bytes[5], td_bytes[6], td_bytes[7]]) as usize;
        p += 8;
        if dl > buf.len().saturating_sub(p) {
            break;
        }
        let dp = &buf[p..p + dl];
        p += dl;
        at = p;

        if !(REG_OP_KEY..=REG_OP_DIR_MAKE).contains(&op) {
            break;
        }

        let mut key = Vec::with_capacity(kl / 2);
        for &chunk in kp.as_chunks::<2>().0 {
            key.push(u16::from_le_bytes(chunk));
        }
        let mut name = Vec::with_capacity(nl / 2);
        for &chunk in np.as_chunks::<2>().0 {
            name.push(u16::from_le_bytes(chunk));
        }

        out.push(JournalRecord {
            op,
            key,
            name,
            val_type,
            data: dp.to_vec(),
        });
    }
    out
}

pub fn has_empty_component(s: &[u16]) -> bool {
    if s.is_empty() {
        return false;
    }
    if s[0] == b'\\' as u16 || s[s.len() - 1] == b'\\' as u16 {
        return true;
    }
    s.windows(2).any(|w| w[0] == b'\\' as u16 && w[1] == b'\\' as u16)
}

pub fn trim_trailing_backslashes(mut s: &[u16]) -> &[u16] {
    while let Some(&last) = s.last() {
        if last == b'\\' as u16 {
            s = &s[..s.len() - 1];
        } else {
            break;
        }
    }
    s
}

#[derive(Debug, PartialEq, Eq)]
pub enum SplitKeyErr {
    ComponentTooLong,
    TooManyLevels,
}

pub fn split_key_path(s: &[u16], max_levels: usize) -> Result<Vec<&[u16]>, SplitKeyErr> {
    let mut out = Vec::new();
    if s.is_empty() {
        return Ok(out);
    }
    let mut i = 0usize;
    loop {
        let mut j = i;
        while j < s.len() && s[j] != b'\\' as u16 {
            j += 1;
        }
        if j - i > KEY_NAME_MAX {
            return Err(SplitKeyErr::ComponentTooLong);
        }
        if out.len() >= max_levels {
            return Err(SplitKeyErr::TooManyLevels);
        }
        out.push(&s[i..j]);
        if j >= s.len() {
            break;
        }
        i = j + 1;
    }
    Ok(out)
}

#[inline]
pub const fn type_ok(t: u32) -> bool {
    matches!(
        t,
        SS_REG_NONE | SS_REG_SZ | SS_REG_EXPAND_SZ | SS_REG_BINARY | SS_REG_DWORD | SS_REG_MULTI_SZ | SS_REG_QWORD
    )
}

#[inline]
pub const fn sam_valid(sam: u32) -> bool {
    (sam & !(0x000F_003F | SS_KEY_WOW64_64KEY | SS_KEY_WOW64_32KEY)) == 0
}

#[inline]
pub const fn sam_both_wow64(sam: u32) -> bool {
    (sam & (SS_KEY_WOW64_64KEY | SS_KEY_WOW64_32KEY)) == (SS_KEY_WOW64_64KEY | SS_KEY_WOW64_32KEY)
}

#[derive(Debug, PartialEq, Eq)]
pub enum RegPredef {
    Root(KeyId),
    PerfDataUnsupported,
    NotPredef,
}

pub fn classify_predefined(h: u64) -> RegPredef {
    let hi = (h >> 32) as u32;
    let lo = h as u32;
    if hi != 0 && hi != 0xFFFF_FFFF {
        return RegPredef::NotPredef;
    }
    for (i, &r) in ROOT_LOW.iter().enumerate() {
        if lo == r {
            return RegPredef::Root(i);
        }
    }
    if matches!(lo, 0x8000_0004 | 0x8000_0050 | 0x8000_0060) {
        return RegPredef::PerfDataUnsupported;
    }
    RegPredef::NotPredef
}

/// Pure-Rust in-memory Win32 registry hive state (independently unit-testable on host!).
pub struct RegHive {
    nodes: Vec<Option<KeyNode>>,
    handles: Vec<HandleEntry>,
    clock: u64,
    pub journal_on: bool,
    warned: Vec<Vec<u16>>,
}

impl Default for RegHive {
    fn default() -> Self {
        Self::new()
    }
}

impl RegHive {
    pub fn new() -> Self {
        let mut nodes = Vec::with_capacity(64);
        for _ in 0..5 {
            nodes.push(Some(KeyNode {
                name: Vec::new(),
                parent: None,
                kids: Vec::new(),
                vals: Vec::new(),
                opens: 0,
                depth: 0,
                wt: 0,
            }));
        }
        let mut hive = Self {
            nodes,
            handles: Vec::with_capacity(32),
            clock: SS_VFS_CLOCK_START,
            journal_on: false,
            warned: Vec::new(),
        };
        // Decision 0085 (provisional): HKLM starts with one empty key `Software` without advancing clock or root wt.
        let saved_clock = hive.clock;
        let saved_root_wt = hive.node(ROOT_HKLM).wt;
        let sw: [u16; 8] = [
            b'S' as u16,
            b'o' as u16,
            b'f' as u16,
            b't' as u16,
            b'w' as u16,
            b'a' as u16,
            b'r' as u16,
            b'e' as u16,
        ];
        let k = hive.kid_add(ROOT_HKLM, &sw);
        hive.clock = saved_clock;
        hive.node_mut(k).wt = saved_clock;
        hive.node_mut(ROOT_HKLM).wt = saved_root_wt;
        hive
    }

    #[inline]
    fn rtick(&mut self) -> u64 {
        self.clock = self.clock.wrapping_add(10_000_000);
        self.clock
    }

    #[inline]
    pub fn node(&self, id: KeyId) -> &KeyNode {
        self.nodes[id].as_ref().expect("live key node")
    }

    #[inline]
    pub fn node_mut(&mut self, id: KeyId) -> &mut KeyNode {
        self.nodes[id].as_mut().expect("live key node")
    }

    pub fn kid_find(&self, par: KeyId, name: &[u16]) -> Option<KeyId> {
        let kids = &self.node(par).kids;
        kids.iter()
            .find(|&&cid| w_eq_ignore_ascii_case(&self.node(cid).name, name))
            .copied()
    }

    pub fn kid_add(&mut self, par: KeyId, name: &[u16]) -> KeyId {
        let depth = self.node(par).depth + 1;
        let t1 = self.rtick();
        let id = self.nodes.len();
        self.nodes.push(Some(KeyNode {
            name: name.to_vec(),
            parent: Some(par),
            kids: Vec::new(),
            vals: Vec::new(),
            opens: 0,
            depth,
            wt: t1,
        }));
        self.node_mut(par).kids.push(id);
        let t2 = self.rtick();
        self.node_mut(par).wt = t2;
        id
    }

    pub fn val_find_idx(&self, k: KeyId, name: &[u16]) -> Option<usize> {
        let vals = &self.node(k).vals;
        vals.iter().position(|v| w_eq_ignore_ascii_case(&v.name, name))
    }

    /// Returns the UTF-16 path below HKCU (no leading backslash) if `k` is under HKCU (or HKCU itself).
    pub fn hkcu_relative_path(&self, k: KeyId) -> Option<Vec<u16>> {
        let mut chain = Vec::new();
        let mut cur = k;
        while let Some(par) = self.node(cur).parent {
            if chain.len() > TREE_DEPTH_MAX {
                return None;
            }
            chain.push(cur);
            cur = par;
        }
        if cur != ROOT_HKCU {
            return None;
        }
        let mut units = Vec::new();
        for (idx, &cid) in chain.iter().rev().enumerate() {
            if idx > 0 {
                units.push(b'\\' as u16);
            }
            units.extend_from_slice(&self.node(cid).name);
        }
        Some(units)
    }

    /// Formats the full key path (e.g. `HKCU\Software\...`) into `ByteFmt` for window-api trace.
    pub fn format_trace_path(&self, k: KeyId, out: &mut ByteFmt) {
        let mut chain = Vec::new();
        let mut cur = Some(k);
        while let Some(id) = cur {
            if chain.len() >= 64 {
                break;
            }
            chain.push(id);
            cur = self.node(id).parent;
        }
        for (pos, &id) in chain.iter().rev().enumerate() {
            let n = self.node(id);
            if n.parent.is_none() && id < 5 {
                out.push_str(ROOT_NAMES[id]);
            } else {
                if pos > 0 {
                    out.push_byte(b'\\');
                }
                out.push_trace_units(&n.name, KEY_NAME_MAX);
            }
        }
    }

    /// Resolves `h` into `(KeyId, access)` or an error distinguishing invalid handle vs foreign token (stop).
    pub fn resolve_handle(&self, h: u64) -> Result<(KeyId, u32, bool), ResolveErr> {
        match classify_predefined(h) {
            RegPredef::Root(id) => return Ok((id, 0xFFFF_FFFF, true)),
            RegPredef::PerfDataUnsupported => return Err(ResolveErr::PerfData),
            RegPredef::NotPredef => {}
        }
        if h == 0 {
            return Err(ResolveErr::InvalidHandle);
        }
        if h <= SS_REG_KEY_BASE || h >= SS_REG_KEY_BASE + SS_HANDLE_REGION_SIZE {
            return Err(ResolveErr::ForeignHandle);
        }
        let off = h - SS_REG_KEY_BASE;
        if !off.is_multiple_of(4) {
            return Err(ResolveErr::InvalidHandle);
        }
        let idx = (off / 4 - 1) as usize;
        match self.handles.get(idx) {
            Some(ent) if ent.used => Ok((ent.key, ent.access, false)),
            _ => Err(ResolveErr::InvalidHandle),
        }
    }

    pub fn alloc_handle(&mut self, key: KeyId, access: u32) -> Option<u64> {
        if (self.handles.len() as u64) + 2 >= SS_HANDLE_REGION_SIZE / 4 {
            return None;
        }
        self.handles.push(HandleEntry {
            used: true,
            key,
            access,
        });
        self.node_mut(key).opens += 1;
        Some(SS_REG_KEY_BASE + 4 * (self.handles.len() as u64))
    }

    pub fn close_handle(&mut self, h: u64) -> Result<(), ResolveErr> {
        match classify_predefined(h) {
            RegPredef::Root(_) => return Ok(()),
            RegPredef::PerfDataUnsupported => return Err(ResolveErr::PerfData),
            RegPredef::NotPredef => {}
        }
        if h == 0 {
            return Err(ResolveErr::InvalidHandle);
        }
        if h <= SS_REG_KEY_BASE || h >= SS_REG_KEY_BASE + SS_HANDLE_REGION_SIZE {
            return Err(ResolveErr::ForeignHandle);
        }
        let off = h - SS_REG_KEY_BASE;
        if !off.is_multiple_of(4) {
            return Err(ResolveErr::InvalidHandle);
        }
        let idx = (off / 4 - 1) as usize;
        let Some(ent) = self.handles.get_mut(idx) else {
            return Err(ResolveErr::InvalidHandle);
        };
        if !ent.used {
            return Err(ResolveErr::InvalidHandle);
        }
        ent.used = false;
        let key = ent.key;
        self.node_mut(key).opens -= 1;
        Ok(())
    }

    /// Sets or overwrites a value on `k`. Returns `(value_index, optional_journal_record)`.
    pub fn value_set(&mut self, k: KeyId, name: &[u16], val_type: u32, data: Vec<u8>) -> (usize, Option<Vec<u8>>) {
        let idx = if let Some(i) = self.val_find_idx(k, name) {
            let v = &mut self.node_mut(k).vals[i];
            v.val_type = val_type;
            v.data = data;
            i
        } else {
            let vals = &mut self.node_mut(k).vals;
            vals.push(RegValue {
                name: name.to_vec(),
                val_type,
                data,
            });
            vals.len() - 1
        };
        let t = self.rtick();
        self.node_mut(k).wt = t;
        let rec = if self.journal_on {
            self.hkcu_relative_path(k).map(|path| {
                let v = &self.node(k).vals[idx];
                encode_journal_record(REG_OP_VALUE, &path, &v.name, v.val_type, &v.data)
            })
        } else {
            None
        };
        (idx, rec)
    }

    /// Removes value `idx` from `k`, returning any HKCU journal record to emit.
    pub fn value_remove(&mut self, k: KeyId, idx: usize) -> Option<Vec<u8>> {
        let rec = if self.journal_on {
            self.hkcu_relative_path(k).map(|path| {
                let v = &self.node(k).vals[idx];
                encode_journal_record(REG_OP_DEL_VALUE, &path, &v.name, 0, &[])
            })
        } else {
            None
        };
        self.node_mut(k).vals.remove(idx);
        let t = self.rtick();
        self.node_mut(k).wt = t;
        rec
    }

    /// Recursively removes `k` and its subtree from the arena.
    pub fn key_free(&mut self, k: KeyId) {
        while let Some(&child) = self.node(k).kids.last() {
            self.key_free(child);
        }
        let parent = self.node(k).parent;
        if let Some(p) = parent {
            let kids = &mut self.node_mut(p).kids;
            if let Some(pos) = kids.iter().position(|&c| c == k) {
                kids.remove(pos);
            }
            let t = self.rtick();
            self.node_mut(p).wt = t;
        }
        self.nodes[k] = None;
    }

    /// Walks or creates a path below HKCU (used by OPFS journal replay).
    pub fn hkcu_path_key(&mut self, path: &[u16], create: bool) -> Option<KeyId> {
        let mut cur = ROOT_HKCU;
        if path.is_empty() {
            return Some(cur);
        }
        let mut i = 0usize;
        loop {
            let mut j = i;
            while j < path.len() && path[j] != b'\\' as u16 {
                j += 1;
            }
            if j == i || j - i > KEY_NAME_MAX {
                return None;
            }
            let seg = &path[i..j];
            let next = match self.kid_find(cur, seg) {
                Some(k) => Some(k),
                None if create => {
                    if self.node(cur).depth as usize >= TREE_DEPTH_MAX {
                        return None;
                    }
                    Some(self.kid_add(cur, seg))
                }
                None => None,
            };
            cur = next?;
            if j >= path.len() {
                break;
            }
            i = j + 1;
        }
        Some(cur)
    }

    /// Applies a decoded journal stream (`op 1..4` to HKCU; `op 5..7` passed to `on_file`).
    pub fn replay_journal<F>(&mut self, buf: &[u8], mut on_file: F)
    where
        F: FnMut(u8, &[u16], &[u8]),
    {
        let prev_journal = self.journal_on;
        self.journal_on = false;
        for rec in decode_journal_records(buf) {
            if rec.op >= REG_OP_FILE_PUT {
                on_file(rec.op, &rec.key, &rec.data);
                continue;
            }
            let create = rec.op == REG_OP_KEY || rec.op == REG_OP_VALUE;
            let Some(k) = self.hkcu_path_key(&rec.key, create) else {
                continue;
            };
            match rec.op {
                REG_OP_KEY => {}
                REG_OP_VALUE => {
                    let _ = self.value_set(k, &rec.name, rec.val_type, rec.data);
                }
                REG_OP_DEL_VALUE => {
                    if let Some(vi) = self.val_find_idx(k, &rec.name) {
                        let _ = self.value_remove(k, vi);
                    }
                }
                REG_OP_DEL_KEY if k != ROOT_HKCU => {
                    self.key_free(k);
                }
                _ => {}
            }
        }
        self.journal_on = prev_journal;
    }

    /// Records whether `s` has already been warned for empty components (case-insensitive dedup).
    pub fn should_warn_empty(&mut self, s: &[u16]) -> bool {
        if !has_empty_component(s) {
            return false;
        }
        if self.warned.iter().any(|w| w_eq_ignore_ascii_case(w, s)) {
            return false;
        }
        self.warned.push(s.to_vec());
        true
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum ResolveErr {
    InvalidHandle,
    ForeignHandle,
    PerfData,
}

// ============================================================================================
// C ABI Exports (linked into engine.wasm & native runtime tests; protected by pthread_mutex_t)
// ============================================================================================

#[cfg(not(test))]
mod ffi {
    use super::*;
    use crate::abi::*;
    use alloc::vec;

    static mut HIVE: Option<RegHive> = None;

    unsafe fn hive_mut() -> &'static mut RegHive {
        let slot = &mut *core::ptr::addr_of_mut!(HIVE);
        if slot.is_none() {
            *slot = Some(RegHive::new());
        }
        slot.as_mut().unwrap_unchecked()
    }

    fn emit_journal(rec: Option<Vec<u8>>) {
        if let Some(buf) = rec {
            unsafe {
                if ss_rt_has_reg_page_put() != 0 {
                    ss_rt_reg_page_put(buf.as_ptr(), buf.len() as u32);
                }
            }
        }
    }

    fn ret(code: u32) -> u32 {
        reg_set(0, code as u64);
        code
    }

    fn key_arg(hive: &RegHive, api: &str, h: u64) -> Option<(KeyId, u32, bool)> {
        match hive.resolve_handle(h) {
            Ok(x) => Some(x),
            Err(ResolveErr::InvalidHandle) => None,
            Err(ResolveErr::PerfData) => stop_str(
                "registry",
                "HKEY_PERFORMANCE_DATA / _TEXT / _NLSTEXT are not implemented",
            ),
            Err(ResolveErr::ForeignHandle) => stop_str(
                api,
                "hKey is neither a predefined key nor a handle issued by the virtual registry",
            ),
        }
    }

    fn check_sam_or_stop(api: &str, sam: u32) {
        if !sam_valid(sam) {
            stop_str(
                api,
                "samDesired has bits that are not implemented (generic, MAXIMUM_ALLOWED)",
            );
        }
    }

    fn split_key_or_stop<'a>(api: &str, s: &'a [u16], max_levels: usize) -> Vec<&'a [u16]> {
        match split_key_path(s, max_levels) {
            Ok(v) => v,
            Err(SplitKeyErr::ComponentTooLong) => stop_str(api, "key name component longer than 255 characters"),
            Err(SplitKeyErr::TooManyLevels) => stop_str(api, "key path has more levels than the page allows per call"),
        }
    }

    fn warn_empty_component(hive: &mut RegHive, api: &str, s: &[u16]) {
        if !hive.should_warn_empty(s) {
            return;
        }
        let ra = ld_u64(reg_get(4));
        let mut b = ByteFmt::with_capacity(192);
        b.push_str("fle: warn: ");
        b.push_str(api);
        b.push_str(": empty component in \"");
        b.push_trace_units(s, 120);
        if ra == SS_CB_RETURN_ADDRESS {
            b.push_str("\" (caller: ss_call_guest)\n");
        } else {
            let _ = writeln!(b, "\" (caller 0x{:x})", ra);
        }
        stderr_write(&b.0);
    }

    fn trace_set(hive: &RegHive, k: KeyId, v: &RegValue) {
        let mut b = ByteFmt::with_capacity(256);
        b.push_str("window-api: RegSetValueExW \"");
        hive.format_trace_path(k, &mut b);
        b.push_str("\" \"");
        b.push_trace_units(&v.name, VALUE_NAME_MAX);
        let _ = write!(b, "\" type={} size={}", v.val_type, v.data.len());
        trace_language(&mut b, &v.name, v);
        b.push_byte(b'\n');
        stderr_write(&b.0);
    }

    fn trace_query(hive: &RegHive, k: KeyId, name: &[u16], v: Option<&RegValue>) {
        let mut b = ByteFmt::with_capacity(256);
        b.push_str("window-api: RegQueryValueExW \"");
        hive.format_trace_path(k, &mut b);
        b.push_str("\" \"");
        b.push_trace_units(name, VALUE_NAME_MAX);
        b.push_str("\" -> ");
        let Some(v) = v else {
            b.push_str("not found\n");
            stderr_write(&b.0);
            return;
        };
        let _ = write!(b, "found type={} size={}", v.val_type, v.data.len());
        trace_language(&mut b, name, v);
        b.push_byte(b'\n');
        stderr_write(&b.0);
    }

    fn open_common(hive: &mut RegHive, api: &str, hkey: u64, sub: &[u16], options: u32, sam: u32, pout: u64) {
        if options != 0 {
            stop_str(api, "ulOptions is not 0 (REG_OPTION_OPEN_LINK is not implemented)");
        }
        if pout == 0 {
            stop_str(api, "phkResult is NULL");
        }
        check_sam_or_stop(api, sam);
        if sam_both_wow64(sam) {
            ret(SS_W32_ERR_INVALID_PARAMETER);
            return;
        }
        let Some((base, _acc, is_pre)) = key_arg(hive, api, hkey) else {
            ret(SS_W32_ERR_INVALID_HANDLE);
            return;
        };
        warn_empty_component(hive, api, sub);
        if sub.first() == Some(&(b'\\' as u16)) {
            ret(SS_W32_ERR_BAD_PATHNAME);
            return;
        }
        let trimmed = trim_trailing_backslashes(sub);
        let parts = split_key_or_stop(api, trimmed, TREE_DEPTH_MAX);
        if parts.is_empty() && is_pre {
            st_u64(pout, hkey);
            ret(SS_W32_ERR_SUCCESS);
            return;
        }
        let mut cur = base;
        for seg in parts {
            if seg.is_empty() {
                ret(SS_W32_ERR_BAD_PATHNAME);
                return;
            }
            let Some(next) = hive.kid_find(cur, seg) else {
                ret(SS_W32_ERR_FILE_NOT_FOUND);
                return;
            };
            cur = next;
        }
        let Some(handle) = hive.alloc_handle(cur, sam) else {
            stop_str("registry", "key handle region exhausted");
        };
        st_u64(pout, handle);
        ret(SS_W32_ERR_SUCCESS);
    }

    fn data_out(api: &str, v: &RegValue, ptype: u64, pdata: u64, pcb: u64) -> u32 {
        if pcb == 0 && pdata != 0 {
            stop_str(
                api,
                "lpcbData is NULL but lpData is not (the page allows NULL only when lpData is NULL)",
            );
        }
        let vsize = v.data.len() as u32;
        if pdata != 0 {
            let cap = ld_u32(pcb);
            if cap < vsize {
                if ptype != 0 {
                    st_u32(ptype, v.val_type);
                }
                st_u32(pcb, vsize);
                return SS_W32_ERR_MORE_DATA;
            }
            if !v.data.is_empty() {
                write_guest_bytes(pdata, &v.data);
            }
        }
        if ptype != 0 {
            st_u32(ptype, v.val_type);
        }
        if pcb != 0 {
            st_u32(pcb, vsize);
        }
        SS_W32_ERR_SUCCESS
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_RegOpenKeyExW() {
        let _guard = lock_reg();
        let api = "RegOpenKeyExW";
        let hkey = reg_get(1);
        let psub = reg_get(2);
        let opts = reg_get(8) as u32;
        let sam = reg_get(9) as u32;
        let pout = arg(5);
        let sub = if psub != 0 {
            read_guest_wstr(api, psub, KEY_NAME_MAX * TREE_DEPTH_MAX)
        } else {
            Vec::new()
        };
        let hive = unsafe { hive_mut() };
        open_common(hive, api, hkey, &sub, opts, sam, pout);
        if trace_on() {
            let mut b = ByteFmt::with_capacity(256);
            b.push_str("window-api: RegOpenKeyExW \"");
            if let Some((bk, _, _)) = key_arg(hive, api, hkey) {
                hive.format_trace_path(bk, &mut b);
            } else {
                let _ = write!(b, "(no key {:#x})", hkey);
            }
            b.push_str("\" \"");
            b.push_trace_units(&sub, KEY_NAME_MAX * TREE_DEPTH_MAX);
            let _ = writeln!(b, "\" -> {}", reg_get(0) as u32);
            stderr_write(&b.0);
        }
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_RegOpenKeyExA() {
        let _guard = lock_reg();
        let api = "RegOpenKeyExA";
        let hkey = reg_get(1);
        let psub = reg_get(2);
        let opts = reg_get(8) as u32;
        let sam = reg_get(9) as u32;
        let pout = arg(5);
        let sub = if psub != 0 {
            read_guest_astr_cp1252(api, psub, KEY_NAME_MAX * TREE_DEPTH_MAX)
        } else {
            Vec::new()
        };
        let hive = unsafe { hive_mut() };
        open_common(hive, api, hkey, &sub, opts, sam, pout);
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_RegCloseKey() {
        let _guard = lock_reg();
        let api = "RegCloseKey";
        let h = reg_get(1);
        let hive = unsafe { hive_mut() };
        match hive.close_handle(h) {
            Ok(()) => {
                ret(SS_W32_ERR_SUCCESS);
            }
            Err(ResolveErr::InvalidHandle) => {
                ret(SS_W32_ERR_INVALID_HANDLE);
            }
            Err(ResolveErr::PerfData) => stop_str(
                "registry",
                "HKEY_PERFORMANCE_DATA / _TEXT / _NLSTEXT are not implemented",
            ),
            Err(ResolveErr::ForeignHandle) => stop_str(
                api,
                "hKey is neither a predefined key nor a handle issued by the virtual registry",
            ),
        }
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_RegCreateKeyExW() {
        let _guard = lock_reg();
        let api = "RegCreateKeyExW";
        let hkey = reg_get(1);
        let psub = reg_get(2);
        let reserved = reg_get(8) as u32;
        let options = arg(5) as u32;
        let sam = arg(6) as u32;
        let sec = arg(7);
        let pout = arg(8);
        let pdisp = arg(9);

        if psub == 0 {
            stop_str(api, "lpSubKey is NULL (the page says it cannot be)");
        }
        if reserved != 0 {
            stop_str(api, "Reserved is not 0");
        }
        if options > 1 {
            stop_str(api, "dwOptions is not REG_OPTION_NON_VOLATILE or REG_OPTION_VOLATILE");
        }
        if sec != 0 {
            stop_str(api, "lpSecurityAttributes is not NULL (not implemented)");
        }
        if pout == 0 {
            stop_str(api, "phkResult is NULL");
        }
        check_sam_or_stop(api, sam);
        if sam_both_wow64(sam) {
            ret(SS_W32_ERR_INVALID_PARAMETER);
            return;
        }
        let sub = read_guest_wstr(api, psub, KEY_NAME_MAX * CREATE_LEVELS_MAX);
        let hive = unsafe { hive_mut() };
        let Some((base, _acc, _is_pre)) = key_arg(hive, api, hkey) else {
            ret(SS_W32_ERR_INVALID_HANDLE);
            return;
        };
        warn_empty_component(hive, api, &sub);
        if sub.first() == Some(&(b'\\' as u16)) {
            ret(SS_W32_ERR_BAD_PATHNAME);
            return;
        }
        let trimmed = trim_trailing_backslashes(&sub);
        let parts = split_key_or_stop(api, trimmed, CREATE_LEVELS_MAX);
        for seg in &parts {
            if seg.is_empty() {
                ret(SS_W32_ERR_BAD_PATHNAME);
                return;
            }
        }
        let mut cur = base;
        let mut disp = 2u32;
        for seg in parts {
            if let Some(k) = hive.kid_find(cur, seg) {
                cur = k;
            } else {
                if cur == ROOT_HKLM || cur == ROOT_HKU {
                    stop_str(
                        api,
                        "creating a direct child of HKEY_LOCAL_MACHINE or HKEY_USERS is not allowed (no code on the page)",
                    );
                }
                if hive.node(cur).depth as usize + 1 > TREE_DEPTH_MAX {
                    stop_str(api, "key tree deeper than 512 levels");
                }
                cur = hive.kid_add(cur, seg);
                disp = 1;
            }
        }
        if disp == 1 {
            if hive.journal_on {
                if let Some(path) = hive.hkcu_relative_path(cur) {
                    emit_journal(Some(encode_journal_record(REG_OP_KEY, &path, &[], 0, &[])));
                }
            }
            if trace_on() {
                let mut b = ByteFmt::with_capacity(192);
                b.push_str("window-api: RegCreateKeyExW created \"");
                hive.format_trace_path(cur, &mut b);
                b.push_str("\"\n");
                stderr_write(&b.0);
            }
        }
        if pdisp != 0 {
            st_u32(pdisp, disp);
        }
        let Some(handle) = hive.alloc_handle(cur, sam) else {
            stop_str("registry", "key handle region exhausted");
        };
        st_u64(pout, handle);
        ret(SS_W32_ERR_SUCCESS);
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_RegSetValueExW() {
        let _guard = lock_reg();
        let api = "RegSetValueExW";
        let hkey = reg_get(1);
        let pname = reg_get(2);
        let reserved = reg_get(8) as u32;
        let vtype = reg_get(9) as u32;
        let pd = arg(5);
        let cb = arg(6) as u32;

        if reserved != 0 {
            stop_str(api, "Reserved is not 0");
        }
        if !type_ok(vtype) {
            stop_str(
                api,
                "value type is not implemented (REG_DWORD_BIG_ENDIAN, REG_LINK, others)",
            );
        }
        if cb as usize > VALUE_DATA_MAX {
            stop_str(api, "value larger than 1 MiB");
        }
        if pd == 0 && cb != 0 {
            warn_cstr(c"RegSetValueExW", SS_W32_ERR_NOACCESS as u64);
            ret(SS_W32_ERR_NOACCESS);
            return;
        }
        if vtype == SS_REG_SZ || vtype == SS_REG_EXPAND_SZ {
            if cb < 2 || !cb.is_multiple_of(2) || ld_u16(pd.wrapping_add(cb as u64 - 2)) != 0 {
                stop_str(api, "string data is not NUL-terminated within cbData");
            }
        } else if vtype == SS_REG_MULTI_SZ {
            if cb < 4
                || !cb.is_multiple_of(2)
                || ld_u16(pd.wrapping_add(cb as u64 - 2)) != 0
                || ld_u16(pd.wrapping_add(cb as u64 - 4)) != 0
            {
                stop_str(api, "REG_MULTI_SZ data does not end in two NULs within cbData");
            }
        } else if vtype == SS_REG_DWORD && cb != 4 {
            stop_str(api, "REG_DWORD with cbData != 4");
        } else if vtype == SS_REG_QWORD && cb != 8 {
            stop_str(api, "REG_QWORD with cbData != 8");
        }
        let hive = unsafe { hive_mut() };
        let Some((k, acc, _)) = key_arg(hive, api, hkey) else {
            ret(SS_W32_ERR_INVALID_HANDLE);
            return;
        };
        if (acc & SS_KEY_SET_VALUE) == 0 {
            ret(SS_W32_ERR_ACCESS_DENIED);
            return;
        }
        let name = if pname != 0 {
            read_guest_wstr(api, pname, VALUE_NAME_MAX)
        } else {
            Vec::new()
        };
        let copy = if cb > 0 {
            read_guest_bytes(pd, cb as usize)
        } else {
            Vec::new()
        };
        let (vi, rec) = hive.value_set(k, &name, vtype, copy);
        emit_journal(rec);
        if trace_on() {
            trace_set(hive, k, &hive.node(k).vals[vi]);
        }
        ret(SS_W32_ERR_SUCCESS);
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_RegQueryValueExW() {
        let _guard = lock_reg();
        let api = "RegQueryValueExW";
        let hkey = reg_get(1);
        let pname = reg_get(2);
        let pres = reg_get(8);
        let ptype = reg_get(9);
        let pdata = arg(5);
        let pcb = arg(6);

        if pres != 0 {
            stop_str(api, "lpReserved is not NULL");
        }
        let hive = unsafe { hive_mut() };
        let Some((k, acc, _)) = key_arg(hive, api, hkey) else {
            ret(SS_W32_ERR_INVALID_HANDLE);
            return;
        };
        if (acc & SS_KEY_QUERY_VALUE) == 0 {
            ret(SS_W32_ERR_ACCESS_DENIED);
            return;
        }
        let name = if pname != 0 {
            read_guest_wstr(api, pname, VALUE_NAME_MAX)
        } else {
            Vec::new()
        };
        let vidx = hive.val_find_idx(k, &name);
        if trace_on() {
            trace_query(hive, k, &name, vidx.map(|i| &hive.node(k).vals[i]));
        }
        let Some(vi) = vidx else {
            ret(SS_W32_ERR_FILE_NOT_FOUND);
            return;
        };
        let st = data_out(api, &hive.node(k).vals[vi], ptype, pdata, pcb);
        ret(st);
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_RegDeleteValueW() {
        let _guard = lock_reg();
        let api = "RegDeleteValueW";
        let hkey = reg_get(1);
        let pname = reg_get(2);
        let hive = unsafe { hive_mut() };
        let Some((k, acc, _)) = key_arg(hive, api, hkey) else {
            ret(SS_W32_ERR_INVALID_HANDLE);
            return;
        };
        if (acc & SS_KEY_SET_VALUE) == 0 {
            ret(SS_W32_ERR_ACCESS_DENIED);
            return;
        }
        let name = if pname != 0 {
            read_guest_wstr(api, pname, VALUE_NAME_MAX)
        } else {
            Vec::new()
        };
        let Some(vi) = hive.val_find_idx(k, &name) else {
            ret(SS_W32_ERR_FILE_NOT_FOUND);
            return;
        };
        let rec = hive.value_remove(k, vi);
        emit_journal(rec);
        ret(SS_W32_ERR_SUCCESS);
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_RegEnumKeyExW() {
        let _guard = lock_reg();
        let api = "RegEnumKeyExW";
        let hkey = reg_get(1);
        let idx = reg_get(2) as u32 as usize;
        let pname = reg_get(8);
        let pcch = reg_get(9);
        let pres = arg(5);
        let pclass = arg(6);
        let pcclass = arg(7);
        let pft = arg(8);

        if pres != 0 {
            stop_str(api, "lpReserved is not NULL");
        }
        if pname == 0 || pcch == 0 {
            stop_str(api, "lpName or lpcchName is NULL");
        }
        if pclass != 0 && pcclass == 0 {
            stop_str(api, "lpClass without lpcchClass");
        }
        let hive = unsafe { hive_mut() };
        let Some((k, acc, _)) = key_arg(hive, api, hkey) else {
            ret(SS_W32_ERR_INVALID_HANDLE);
            return;
        };
        if (acc & SS_KEY_ENUMERATE_SUB_KEYS) == 0 {
            ret(SS_W32_ERR_ACCESS_DENIED);
            return;
        }
        let Some(&cid) = hive.node(k).kids.get(idx) else {
            ret(SS_W32_ERR_NO_MORE_ITEMS);
            return;
        };
        let child = hive.node(cid);
        if (ld_u32(pcch) as usize) < child.name.len() + 1 {
            ret(SS_W32_ERR_MORE_DATA);
            return;
        }
        write_guest_wstr_nul(pname, &child.name);
        st_u32(pcch, child.name.len() as u32);
        if pclass != 0 {
            if ld_u32(pcclass) < 1 {
                ret(SS_W32_ERR_MORE_DATA);
                return;
            }
            st_u16(pclass, 0);
        }
        if pcclass != 0 {
            st_u32(pcclass, 0);
        }
        if pft != 0 {
            st_u64(pft, child.wt);
        }
        ret(SS_W32_ERR_SUCCESS);
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_RegEnumValueW() {
        let _guard = lock_reg();
        let api = "RegEnumValueW";
        let hkey = reg_get(1);
        let idx = reg_get(2) as u32 as usize;
        let pname = reg_get(8);
        let pcch = reg_get(9);
        let pres = arg(5);
        let ptype = arg(6);
        let pdata = arg(7);
        let pcb = arg(8);

        if pres != 0 {
            stop_str(api, "lpReserved is not NULL");
        }
        if pname == 0 || pcch == 0 {
            warn_cstr(c"RegEnumValueW", SS_W32_ERR_INVALID_PARAMETER as u64);
            ret(SS_W32_ERR_INVALID_PARAMETER);
            return;
        }
        let hive = unsafe { hive_mut() };
        let Some((k, acc, _)) = key_arg(hive, api, hkey) else {
            ret(SS_W32_ERR_INVALID_HANDLE);
            return;
        };
        if trace_on() {
            let mut b = ByteFmt::with_capacity(192);
            b.push_str("window-api: RegEnumValueW \"");
            hive.format_trace_path(k, &mut b);
            let _ = writeln!(b, "\" #{} of {}", idx, hive.node(k).vals.len());
            stderr_write(&b.0);
        }
        if (acc & SS_KEY_QUERY_VALUE) == 0 {
            ret(SS_W32_ERR_ACCESS_DENIED);
            return;
        }
        let Some(v) = hive.node(k).vals.get(idx) else {
            ret(SS_W32_ERR_NO_MORE_ITEMS);
            return;
        };
        if (ld_u32(pcch) as usize) < v.name.len() + 1 {
            ret(SS_W32_ERR_MORE_DATA);
            return;
        }
        let st = data_out(api, v, ptype, pdata, pcb);
        if st != 0 {
            ret(st);
            return;
        }
        write_guest_wstr_nul(pname, &v.name);
        st_u32(pcch, v.name.len() as u32);
        ret(SS_W32_ERR_SUCCESS);
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_RegQueryInfoKeyW() {
        let _guard = lock_reg();
        let api = "RegQueryInfoKeyW";
        let hkey = reg_get(1);
        let pclass = reg_get(2);
        let pcclass = reg_get(8);
        let pres = reg_get(9);
        let psec = arg(11);

        if pres != 0 {
            stop_str(api, "lpReserved is not NULL");
        }
        if psec != 0 {
            stop_str(
                api,
                "lpcbSecurityDescriptor is not NULL (security descriptors are not modelled)",
            );
        }
        let hive = unsafe { hive_mut() };
        let Some((k, acc, _)) = key_arg(hive, api, hkey) else {
            ret(SS_W32_ERR_INVALID_HANDLE);
            return;
        };
        if (acc & SS_KEY_QUERY_VALUE) == 0 {
            ret(SS_W32_ERR_ACCESS_DENIED);
            return;
        }
        if pclass != 0 && pcclass == 0 {
            ret(SS_W32_ERR_INVALID_PARAMETER);
            return;
        }
        if pclass != 0 {
            if ld_u32(pcclass) < 1 {
                ret(SS_W32_ERR_MORE_DATA);
                return;
            }
            st_u16(pclass, 0);
        }
        if pcclass != 0 {
            st_u32(pcclass, 0);
        }
        let kn = hive.node(k);
        let mut maxsub = 0u32;
        for &cid in &kn.kids {
            let l = hive.node(cid).name.len() as u32;
            if l > maxsub {
                maxsub = l;
            }
        }
        let mut maxval_name = 0u32;
        let mut maxval = 0u32;
        for v in &kn.vals {
            let nl = v.name.len() as u32;
            let dl = v.data.len() as u32;
            if nl > maxval_name {
                maxval_name = nl;
            }
            if dl > maxval {
                maxval = dl;
            }
        }
        if arg(5) != 0 {
            st_u32(arg(5), kn.kids.len() as u32);
        }
        if arg(6) != 0 {
            st_u32(arg(6), maxsub);
        }
        if arg(7) != 0 {
            st_u32(arg(7), 0);
        }
        if arg(8) != 0 {
            st_u32(arg(8), kn.vals.len() as u32);
        }
        if arg(9) != 0 {
            st_u32(arg(9), maxval_name);
        }
        if arg(10) != 0 {
            st_u32(arg(10), maxval);
        }
        if arg(12) != 0 {
            st_u64(arg(12), kn.wt);
        }
        ret(SS_W32_ERR_SUCCESS);
    }

    fn delete_key_common(api: &'static str, hkey: u64, psub: u64) {
        if psub == 0 {
            stop_str(api, "lpSubKey is NULL (the page says it cannot be)");
        }
        let sub = read_guest_wstr(api, psub, KEY_NAME_MAX * TREE_DEPTH_MAX);
        if sub.is_empty() {
            stop_str(api, "empty lpSubKey is not defined");
        }
        let hive = unsafe { hive_mut() };
        let Some((base, _acc, _)) = key_arg(hive, api, hkey) else {
            ret(SS_W32_ERR_INVALID_HANDLE);
            return;
        };
        warn_empty_component(hive, api, &sub);
        let parts = split_key_or_stop(api, &sub, TREE_DEPTH_MAX);
        let mut cur = Some(base);
        for seg in parts {
            let Some(c) = cur else { break };
            if seg.is_empty() {
                ret(SS_W32_ERR_BAD_PATHNAME);
                return;
            }
            cur = hive.kid_find(c, seg);
        }
        let Some(target) = cur else {
            ret(SS_W32_ERR_FILE_NOT_FOUND);
            return;
        };
        if !hive.node(target).kids.is_empty() {
            ret(SS_W32_ERR_ACCESS_DENIED);
            return;
        }
        if hive.node(target).opens != 0 {
            stop_str(api, "deleting a key that still has open handles is not implemented");
        }
        if hive.journal_on {
            if let Some(path) = hive.hkcu_relative_path(target) {
                emit_journal(Some(encode_journal_record(REG_OP_DEL_KEY, &path, &[], 0, &[])));
            }
        }
        hive.key_free(target);
        ret(SS_W32_ERR_SUCCESS);
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_RegDeleteKeyW() {
        let _guard = lock_reg();
        delete_key_common("RegDeleteKeyW", reg_get(1), reg_get(2));
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_RegDeleteKeyExW() {
        let _guard = lock_reg();
        let reserved = reg_get(9) as u32;
        if reserved != 0 {
            ret(SS_W32_ERR_INVALID_PARAMETER);
            return;
        }
        delete_key_common("RegDeleteKeyExW", reg_get(1), reg_get(2));
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_RegFlushKey() {
        let _guard = lock_reg();
        let api = "RegFlushKey";
        let hkey = reg_get(1);
        let hive = unsafe { hive_mut() };
        if key_arg(hive, api, hkey).is_none() {
            ret(SS_W32_ERR_INVALID_HANDLE);
            return;
        }
        ret(SS_W32_ERR_SUCCESS);
    }

    fn emit_file_record(op: u8, w: *const u16, n: usize, data: *const u8, size: u64) {
        let _guard = lock_reg();
        let hive = unsafe { hive_mut() };
        if !hive.journal_on || unsafe { ss_rt_has_reg_page_put() } == 0 {
            return;
        }
        let key = if w.is_null() || n == 0 {
            &[]
        } else {
            unsafe { core::slice::from_raw_parts(w, n) }
        };
        let payload = if op == REG_OP_FILE_PUT && !data.is_null() && size > 0 {
            unsafe { core::slice::from_raw_parts(data, size as usize) }
        } else {
            &[]
        };
        let rec = encode_journal_record(op, key, &[], 0, payload);
        unsafe { ss_rt_reg_page_put(rec.as_ptr(), rec.len() as u32) };
    }

    #[no_mangle]
    pub extern "C" fn ss_kept_file_put(w: *const u16, n: usize, data: *const u8, size: u64) {
        emit_file_record(REG_OP_FILE_PUT, w, n, data, size);
    }

    #[no_mangle]
    pub extern "C" fn ss_kept_file_del(w: *const u16, n: usize) {
        emit_file_record(REG_OP_FILE_DEL, w, n, core::ptr::null(), 0);
    }

    #[no_mangle]
    pub extern "C" fn ss_kept_dir_make(w: *const u16, n: usize) {
        emit_file_record(REG_OP_DIR_MAKE, w, n, core::ptr::null(), 0);
    }

    #[no_mangle]
    pub extern "C" fn ss_reg_restore_saved() {
        let _guard = lock_reg();
        if unsafe { ss_rt_has_reg_page_saved() } == 0 {
            return;
        }
        let n = unsafe { ss_rt_reg_page_saved(core::ptr::null_mut(), 0) } as usize;
        let hive = unsafe { hive_mut() };
        if n > 0 {
            let mut buf = vec![0u8; n];
            let got = unsafe { ss_rt_reg_page_saved(buf.as_mut_ptr(), n as u32) } as usize;
            if got != n {
                stop_str("registry", "the saved registry changed between the two reads");
            }
            hive.replay_journal(&buf, |op, key, data| unsafe {
                match op {
                    REG_OP_FILE_PUT => {
                        let copy = malloc_copy(data);
                        ss_rt_vfs_restore_put(key.as_ptr(), key.len(), copy, data.len() as u64);
                    }
                    REG_OP_FILE_DEL => {
                        ss_rt_vfs_restore_drop(key.as_ptr(), key.len());
                    }
                    REG_OP_DIR_MAKE => {
                        ss_rt_vfs_restore_mkdir(key.as_ptr(), key.len());
                    }
                    _ => {}
                }
            });
        }
        hive.journal_on = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trace_omits_registry_payloads_other_than_locale_tags() {
        let mut b = ByteFmt::with_capacity(32);
        let mut v = RegValue {
            name: w("Owner"),
            val_type: SS_REG_SZ,
            data: b"A\0B\0\0\0".to_vec(),
        };
        trace_language(&mut b, &v.name, &v);
        assert!(b.0.is_empty());
        v.data = b"1\0A\0\0\0".to_vec();
        trace_language(&mut b, &w("Program Language"), &v);
        assert!(b.0.is_empty());
        v.data = b"d\0e\0\0\0".to_vec();
        trace_language(&mut b, &w("Program Language"), &v);
        assert_eq!(b.0, b" value=\"de?\"");
    }

    fn w(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    #[test]
    fn initial_hive_has_hklm_software_and_empty_hkcu() {
        let hive = RegHive::new();
        assert!(hive.kid_find(ROOT_HKLM, &w("SOFTWARE")).is_some());
        assert!(hive.kid_find(ROOT_HKCU, &w("Software")).is_none());
        assert_eq!(hive.node(ROOT_HKLM).wt, 0);
        let sw = hive.kid_find(ROOT_HKLM, &w("Software")).unwrap();
        assert_eq!(hive.node(sw).wt, SS_VFS_CLOCK_START);
    }

    #[test]
    fn journal_round_trip_persistence_hkcu_and_user_files() {
        let mut h1 = RegHive::new();
        h1.journal_on = true;
        let mut log = Vec::new();

        // Create nested HKCU keys with UTF-16 surrogate pair + CJK
        let k_sw = h1.kid_add(ROOT_HKCU, &w("Software"));
        log.extend_from_slice(&encode_journal_record(
            REG_OP_KEY,
            &h1.hkcu_relative_path(k_sw).unwrap(),
            &[],
            0,
            &[],
        ));
        let k_il = h1.kid_add(k_sw, &w("Image-Line"));
        let k_sub = h1.kid_add(k_il, &w("プロジェクト🎹"));
        log.extend_from_slice(&encode_journal_record(
            REG_OP_KEY,
            &h1.hkcu_relative_path(k_sub).unwrap(),
            &[],
            0,
            &[],
        ));

        // Set DWORD, REG_SZ, and delete one value
        let (_, rec1) = h1.value_set(k_sub, &w("DPI"), SS_REG_DWORD, 144u32.to_le_bytes().to_vec());
        log.extend_from_slice(&rec1.unwrap());
        let mut sz_bytes = Vec::new();
        for u in w("Audio🎵\0") {
            sz_bytes.extend_from_slice(&u.to_le_bytes());
        }
        let (_, rec2) = h1.value_set(k_sub, &w("Name"), SS_REG_SZ, sz_bytes.clone());
        log.extend_from_slice(&rec2.unwrap());
        let (_, rec3) = h1.value_set(k_sub, &w("Temp"), SS_REG_DWORD, 1u32.to_le_bytes().to_vec());
        log.extend_from_slice(&rec3.unwrap());
        let ti = h1.val_find_idx(k_sub, &w("temp")).unwrap();
        let rec4 = h1.value_remove(k_sub, ti);
        log.extend_from_slice(&rec4.unwrap());

        // Add user file records (op 5, 7, 6)
        log.extend_from_slice(&encode_journal_record(
            REG_OP_DIR_MAKE,
            &w(r"C:\Users\user\Projects"),
            &[],
            0,
            &[],
        ));
        log.extend_from_slice(&encode_journal_record(
            REG_OP_FILE_PUT,
            &w(r"C:\Users\user\Projects\a.flp"),
            &[],
            0,
            b"FLhd\x06\x00",
        ));
        log.extend_from_slice(&encode_journal_record(
            REG_OP_FILE_DEL,
            &w(r"C:\Users\user\Projects\old.flp"),
            &[],
            0,
            &[],
        ));

        // Replay into fresh hive
        let mut h2 = RegHive::new();
        let mut file_ops = Vec::new();
        h2.replay_journal(&log, |op, key, data| {
            file_ops.push((op, String::from_utf16_lossy(key), data.to_vec()));
        });

        let k2 = h2
            .hkcu_path_key(&w("software\\IMAGE-LINE\\プロジェクト🎹"), false)
            .unwrap();
        let dpi = &h2.node(k2).vals[h2.val_find_idx(k2, &w("dpi")).unwrap()];
        assert_eq!(dpi.val_type, SS_REG_DWORD);
        assert_eq!(dpi.data, 144u32.to_le_bytes());
        let nm = &h2.node(k2).vals[h2.val_find_idx(k2, &w("NAME")).unwrap()];
        assert_eq!(nm.val_type, SS_REG_SZ);
        assert_eq!(nm.data, sz_bytes);
        assert!(h2.val_find_idx(k2, &w("Temp")).is_none());

        assert_eq!(file_ops.len(), 3);
        assert_eq!(file_ops[0].0, REG_OP_DIR_MAKE);
        assert_eq!(
            file_ops[1],
            (
                REG_OP_FILE_PUT,
                r"C:\Users\user\Projects\a.flp".into(),
                b"FLhd\x06\x00".to_vec()
            )
        );
        assert_eq!(file_ops[2].0, REG_OP_FILE_DEL);
    }

    #[test]
    fn corrupt_and_truncated_registry_journal_payloads_never_panic_or_oob() {
        let good = encode_journal_record(REG_OP_VALUE, &w("Software\\OK"), &w("V"), SS_REG_DWORD, &[1, 2, 3, 4]);

        // 1. Every single prefix truncation of a valid record
        for cut in 0..good.len() {
            assert!(decode_journal_records(&good[..cut]).is_empty(), "cut={cut}");
        }
        assert_eq!(decode_journal_records(&good).len(), 1);

        // 2. Valid record followed by truncated second record -> first preserved, second cleanly stops
        let mut with_tail = good.clone();
        with_tail.extend_from_slice(&good[..good.len() - 1]);
        assert_eq!(decode_journal_records(&with_tail).len(), 1);

        // 3. Odd UTF-16 byte length in key or name
        let mut odd_key = vec![REG_OP_KEY];
        odd_key.extend_from_slice(&3u32.to_le_bytes()); // odd byte length!
        odd_key.extend_from_slice(&[0u8; 32]);
        assert!(decode_journal_records(&odd_key).is_empty());

        // 4. u32::MAX lengths (integer overflow attack on 32-bit wasm32!)
        let mut overflow = vec![REG_OP_VALUE];
        overflow.extend_from_slice(&0xFFFF_FFFEu32.to_le_bytes());
        overflow.extend_from_slice(&[0u8; 32]);
        assert!(decode_journal_records(&overflow).is_empty());

        // 5. Data length u32::MAX
        let mut overflow_data = vec![REG_OP_VALUE];
        overflow_data.extend_from_slice(&0u32.to_le_bytes()); // kl = 0
        overflow_data.extend_from_slice(&0u32.to_le_bytes()); // nl = 0
        overflow_data.extend_from_slice(&4u32.to_le_bytes()); // type
        overflow_data.extend_from_slice(&u32::MAX.to_le_bytes()); // dl = MAX
        assert!(decode_journal_records(&overflow_data).is_empty());

        // 6. Invalid op codes (0 and 8 and 255)
        for bad_op in [0u8, 8u8, 255u8] {
            let mut rec = good.clone();
            rec[0] = bad_op;
            assert!(decode_journal_records(&rec).is_empty());
        }
    }

    #[test]
    fn key_path_splitting_empty_components_and_handles() {
        assert!(has_empty_component(&w(r"\Leading")));
        assert!(has_empty_component(&w(r"Trailing\")));
        assert!(has_empty_component(&w(r"Mid\\Double")));
        assert!(!has_empty_component(&w(r"Software\Image-Line")));
        assert_eq!(trim_trailing_backslashes(&w(r"Software\\\")), &w("Software")[..]);

        // Component length > 255 rejected
        let long_seg = w(&"A".repeat(256));
        assert_eq!(split_key_path(&long_seg, 32), Err(SplitKeyErr::ComponentTooLong));
        // > 32 levels rejected for CreateKey
        let deep = w(&(0..33).map(|_| "a").collect::<Vec<_>>().join("\\"));
        assert_eq!(
            split_key_path(&deep, CREATE_LEVELS_MAX),
            Err(SplitKeyErr::TooManyLevels)
        );

        // Handle lifecycle: open, resolve, close, double-close -> InvalidHandle
        let mut hive = RegHive::new();
        let sw = hive.kid_find(ROOT_HKLM, &w("Software")).unwrap();
        let h = hive.alloc_handle(sw, SS_KEY_QUERY_VALUE).unwrap();
        assert_eq!(hive.resolve_handle(h), Ok((sw, SS_KEY_QUERY_VALUE, false)));
        assert_eq!(hive.node(sw).opens, 1);
        assert_eq!(hive.close_handle(h), Ok(()));
        assert_eq!(hive.node(sw).opens, 0);
        assert_eq!(hive.resolve_handle(h), Err(ResolveErr::InvalidHandle));
        assert_eq!(hive.close_handle(h), Err(ResolveErr::InvalidHandle));

        // Both zero-extended and sign-extended predefined handles accepted
        assert_eq!(classify_predefined(0x0000_0000_8000_0001), RegPredef::Root(ROOT_HKCU));
        assert_eq!(classify_predefined(0xFFFF_FFFF_8000_0001), RegPredef::Root(ROOT_HKCU));
        assert_eq!(classify_predefined(0x8000_0004), RegPredef::PerfDataUnsupported);
        assert!(sam_both_wow64(0x20019 | SS_KEY_WOW64_32KEY | SS_KEY_WOW64_64KEY));
        assert!(!sam_both_wow64(0x20019 | SS_KEY_WOW64_32KEY));
    }

    #[test]
    fn replay_ignores_hkcu_root_delete_and_preserves_original_value_casing() {
        let mut hive = RegHive::new();
        let k = hive.hkcu_path_key(&w("Software\\App"), true).unwrap();
        let _ = hive.value_set(k, &w("MixedCase"), SS_REG_DWORD, 1u32.to_le_bytes().to_vec());
        let _ = hive.value_set(k, &w("mixedcase"), SS_REG_DWORD, 2u32.to_le_bytes().to_vec());
        assert_eq!(hive.node(k).vals.len(), 1);
        assert_eq!(hive.node(k).vals[0].name, w("MixedCase"));
        assert_eq!(hive.node(k).vals[0].data, 2u32.to_le_bytes());

        // Journal trying to delete HKCU root (empty key) or missing key/value must not crash or wipe HKCU
        let mut log = Vec::new();
        log.extend_from_slice(&encode_journal_record(REG_OP_DEL_KEY, &[], &[], 0, &[]));
        log.extend_from_slice(&encode_journal_record(
            REG_OP_DEL_KEY,
            &w("Software\\NoSuch"),
            &[],
            0,
            &[],
        ));
        log.extend_from_slice(&encode_journal_record(
            REG_OP_DEL_VALUE,
            &w("Software\\App"),
            &w("NoSuch"),
            0,
            &[],
        ));
        hive.replay_journal(&log, |_, _, _| {});
        assert!(hive.hkcu_path_key(&w("Software\\App"), false).is_some());
    }

    #[test]
    fn fuzz_random_corrupt_journal_payloads_never_panic() {
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        let mut next = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        let mut hive = RegHive::new();
        for _ in 0..500 {
            let len = (next() % 96) as usize;
            let mut buf = Vec::with_capacity(len);
            for _ in 0..len {
                buf.push((next() & 0xff) as u8);
            }
            let _ = decode_journal_records(&buf);
            hive.replay_journal(&buf, |_, _, _| {});
        }
    }

    #[test]
    fn concurrent_multithreaded_hive_stress_maintains_arena_integrity() {
        use std::sync::{Arc, Mutex};
        let hive = Arc::new(Mutex::new(RegHive::new()));
        let mut threads = Vec::new();
        for t in 0..8u32 {
            let h = Arc::clone(&hive);
            threads.push(std::thread::spawn(move || {
                for i in 0..50u32 {
                    let mut g = h.lock().unwrap();
                    let path = w(&format!("Software\\Thread{t}\\Sub{i}"));
                    let kid = g.hkcu_path_key(&path, true).unwrap();
                    let handle = g.alloc_handle(kid, SS_KEY_QUERY_VALUE | SS_KEY_SET_VALUE).unwrap();
                    let _ = g.value_set(kid, &w("Val"), SS_REG_DWORD, i.to_le_bytes().to_vec());
                    let vi = g.val_find_idx(kid, &w("val")).unwrap();
                    assert_eq!(g.node(kid).vals[vi].data, i.to_le_bytes());
                    assert_eq!(g.close_handle(handle), Ok(()));
                }
            }));
        }
        for th in threads {
            th.join().unwrap();
        }
        let g = hive.lock().unwrap();
        for t in 0..8u32 {
            let k = g.kid_find(ROOT_HKCU, &w("Software")).unwrap();
            let kt = g.kid_find(k, &w(&format!("Thread{t}"))).unwrap();
            assert_eq!(g.node(kt).kids.len(), 50);
            assert_eq!(g.node(kt).opens, 0);
        }
    }

    /// The values a synthetic `.reg` import writes (no real licence data): (key below HKCU, value name, type, data)
    fn synthetic_registration() -> Vec<(&'static str, &'static str, u32, Vec<u8>)> {
        let utf16z = |s: &str| -> Vec<u8> {
            let mut b = Vec::new();
            for u in s.encode_utf16().chain(core::iter::once(0)) {
                b.extend_from_slice(&u.to_le_bytes());
            }
            b
        };
        let reg = r"Software\Image-Line\Registrations";
        let sub = r"Software\Image-Line\Registrations\Sub";
        let mut multi = utf16z("A");
        multi.extend(utf16z("B"));
        multi.extend([0, 0]);
        vec![
            (reg, "Owner", SS_REG_SZ, utf16z("SYNTHETIC-OWNER")),
            (reg, "Flags", SS_REG_DWORD, 0x0403u32.to_le_bytes().to_vec()),
            (
                reg,
                "Stamp",
                SS_REG_QWORD,
                0x0123_4567_89AB_CDEFu64.to_le_bytes().to_vec(),
            ),
            (
                reg,
                "Blob",
                SS_REG_BINARY,
                (0..4096u32).map(|i| (i * 7 % 256) as u8).collect(),
            ),
            (sub, "Long", SS_REG_SZ, utf16z(&"S".repeat(6000))),
            (sub, "Empty", SS_REG_BINARY, Vec::new()),
            (sub, "Multi", SS_REG_MULTI_SZ, multi),
        ]
    }

    /// Creates `path` below HKCU as RegCreateKeyExW does (a key record for each level it makes), and returns the key.
    fn create_hkcu_key(hive: &mut RegHive, path: &str, log: &mut Vec<u8>) -> KeyId {
        let mut cur = ROOT_HKCU;
        for seg in path.split('\\') {
            cur = match hive.kid_find(cur, &w(seg)) {
                Some(k) => k,
                None => {
                    let k = hive.kid_add(cur, &w(seg));
                    let rel = hive.hkcu_relative_path(k).unwrap();
                    log.extend_from_slice(&encode_journal_record(REG_OP_KEY, &rel, &[], 0, &[]));
                    k
                }
            };
        }
        cur
    }

    fn value_of(hive: &RegHive, path: &str, name: &str) -> Option<(u32, Vec<u8>)> {
        let mut k = ROOT_HKCU;
        for seg in path.split('\\') {
            k = hive.kid_find(k, &w(seg))?;
        }
        let vi = hive.val_find_idx(k, &w(name))?;
        let v = &hive.node(k).vals[vi];
        Some((v.val_type, v.data.clone()))
    }

    #[test]
    fn registration_values_round_trip_through_the_journal() {
        let mut h1 = RegHive::new();
        h1.journal_on = true;
        let mut log = Vec::new();
        for (path, name, ty, data) in synthetic_registration() {
            let k = create_hkcu_key(&mut h1, path, &mut log);
            let (_, rec) = h1.value_set(k, &w(name), ty, data);
            log.extend_from_slice(&rec.expect("a value under HKCU is kept"));
        }
        // a shorter binary value written under another casing replaces the first one
        let k = create_hkcu_key(&mut h1, r"Software\Image-Line\Registrations", &mut log);
        let (_, rec) = h1.value_set(k, &w("blob"), SS_REG_BINARY, vec![0xDE, 0xAD, 0xBE, 0xEF]);
        log.extend_from_slice(&rec.unwrap());
        // a deleted value stays deleted after the reload
        let sub = create_hkcu_key(&mut h1, r"Software\Image-Line\Registrations\Sub", &mut log);
        let vi = h1.val_find_idx(sub, &w("EMPTY")).unwrap();
        log.extend_from_slice(&h1.value_remove(sub, vi).unwrap());

        let mut h2 = RegHive::new();
        h2.replay_journal(&log, |_, _, _| {});
        for (path, name, ty, data) in synthetic_registration() {
            let want = match name {
                "Empty" => None,
                "Blob" => Some((SS_REG_BINARY, vec![0xDE, 0xAD, 0xBE, 0xEF])),
                _ => Some((ty, data)),
            };
            assert_eq!(value_of(&h2, path, name), want, "{path}\\{name}");
        }
    }

    #[test]
    fn binary_value_record_is_the_page_wire_format() {
        // the bytes app/test/unit/reg-journal.test.ts checks as well (the page reads this record)
        let rec = encode_journal_record(REG_OP_VALUE, &w("K"), &w("N"), SS_REG_BINARY, &[0, 0xFF]);
        assert_eq!(
            rec,
            [2, 2, 0, 0, 0, 0x4B, 0, 2, 0, 0, 0, 0x4E, 0, 3, 0, 0, 0, 2, 0, 0, 0, 0, 0xFF]
        );
    }
}
