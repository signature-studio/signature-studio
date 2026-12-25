//! The hybrid of the engine build (decision 0230): the stages hybn0 and hybrid of app/scripts/build-engine-bundle.sh, in this program.
//! hybrid-n0: for each module of the list, ss-wasmgen with dummy addresses (the arguments of the file --args); the C functions that the
//! direct code calls (the imports of module c) go to exports.rsp, sorted and without duplicates; a listed function that is not emitted is an error.
//! hybrid: ss-wasmgen (the link addresses of the C part are its exports, not arguments: the modules do not depend on the link map); wasm-opt -Oz of each direct module; wasm-merge of the direct modules,
//! then into the C part; the output has no import of module c and no import of a lifted function (f_<va>) from env.
//! --separate NAMES (Issue #1342): the named modules are not merged; each is written to --separate-dir as <DLL stem>.wasm, a module of its own
//! that the page instantiates, without custom sections (its table is wasm-func-names-<module>.tsv in the work directory). The engine calls its xmod_call export through env.ss_xmod_table; its imports are the C part's exports.
//! A module whose list is missing or empty is skipped (as the shell did). The lists are lowered-<module>.txt in --lists, one VA per line.
//! The merges keep the names (-g) for the table of the function names (names_table), which is written to the work directory before the shipped
//! output drops every custom section (without_custom_sections): the shipped engine and separated modules have none.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

/// The table of the functions of the engine (names_table), written to the work directory; ss-build copies it to lift/out-app/gen.
const FUNC_NAMES: &str = "wasm-func-names.tsv";

struct Module {
    name: String,
    pe: String,
    args: Vec<String>,
}

/// A module of hybrid after its own steps: its wasm-opt -Oz output, the file of a separate module (--separate),
/// and its cache stem when built in full mode (`lists.is_none()`).
struct Built {
    oz: PathBuf,
    separated: Option<PathBuf>,
    cache_stem: Option<String>,
}

fn opts(args: &[String]) -> Result<BTreeMap<String, String>, String> {
    let mut m = BTreeMap::new();
    let mut i = 0;
    while i < args.len() {
        if !args[i].starts_with("--") || i + 1 >= args.len() {
            return Err(format!("expected --NAME VALUE, got {}", args[i]));
        }
        m.insert(args[i][2..].to_string(), args[i + 1].clone());
        i += 2;
    }
    Ok(m)
}

fn req<'a>(m: &'a BTreeMap<String, String>, k: &str) -> Result<&'a str, String> {
    m.get(k).map(String::as_str).ok_or_else(|| format!("missing --{k}"))
}

/// The modules: one line each, `NAME<TAB>DLL FILE<TAB>ARGS` (the arguments of the one-module ss-wasmgen; paths relative to the repository).
fn read_modules(path: &str) -> Result<Vec<Module>, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("{path}: {e}"))?;
    modules_of(&text).map_err(|e| format!("{path}: {e}"))
}

fn modules_of(text: &str) -> Result<Vec<Module>, String> {
    let mut out = Vec::new();
    for l in text.lines() {
        if l.trim().is_empty() || l.starts_with('#') {
            continue;
        }
        let f: Vec<&str> = l.split('\t').collect();
        if f.len() < 2 {
            return Err(format!("a line without the DLL file: {l}"));
        }
        let args = f[2..].join(" ").split_whitespace().map(str::to_string).collect();
        out.push(Module {
            name: f[0].to_string(),
            pe: f[1].to_string(),
            args,
        });
    }
    Ok(out)
}

fn parse_hex(s: &str) -> Result<u64, String> {
    u64::from_str_radix(s.trim().trim_start_matches("0x"), 16).map_err(|e| format!("bad VA {s}: {e}"))
}

/// The list of a module (its VAs), or None when the list is missing or empty (the shell skipped such a module).
fn list_of(dir: &Path, name: &str) -> Result<Option<Vec<u64>>, String> {
    let p = dir.join(format!("lowered-{name}.txt"));
    match std::fs::metadata(&p) {
        Ok(m) if m.len() > 0 => {}
        _ => return Ok(None),
    }
    let text = std::fs::read_to_string(&p).map_err(|e| format!("{}: {e}", p.display()))?;
    let mut v = Vec::new();
    for l in text.lines().filter(|l| !l.trim().is_empty()) {
        v.push(parse_hex(l.split_whitespace().next().unwrap())?);
    }
    Ok(Some(v))
}

/// One module through the one-module ss-wasmgen (when `list` is Some, uses `--hybrid-only`; when None, Zero-Clift mode compiles all functions with `--interp-fallback`).
fn compile_module(
    m: &Module,
    dll_dir: &Path,
    extra: &[String],
    list: Option<&Path>,
    out: &Path,
    report: &Path,
) -> Result<(), String> {
    let mut argv: Vec<String> = vec![
        "ss-wasmgen".into(),
        dll_dir.join(&m.pe).display().to_string(),
        out.display().to_string(),
    ];
    argv.extend(m.args.iter().cloned());
    argv.extend(extra.iter().cloned());
    if let Some(lp) = list {
        argv.extend(["--hybrid-only".into(), lp.display().to_string()]);
    } else {
        argv.push("--interp-fallback".into());
    }
    argv.extend(["--report".into(), report.display().to_string()]);
    if crate::compile_cli(&argv) != ExitCode::SUCCESS {
        return Err(format!("ss-wasmgen failed for module {}", m.name));
    }
    Ok(())
}

/// The listed functions that the report shows as emitted (status ok); the same check as chk_lowered.py.
fn check_listed(name: &str, list: &[u64], report: &Path) -> Result<(), String> {
    let text = std::fs::read_to_string(report).map_err(|e| format!("{}: {e}", report.display()))?;
    let mut ok = BTreeSet::new();
    let mut why = BTreeMap::new();
    for l in text.lines() {
        let f: Vec<&str> = l.split('\t').collect();
        if f[0] == "va" || f.len() < 8 {
            continue;
        }
        let va = parse_hex(f[0])?;
        if f[7] == "ok" {
            ok.insert(va);
        } else {
            why.insert(va, f[7].to_string());
        }
    }
    let want: BTreeSet<u64> = list.iter().copied().collect();
    let missing: Vec<u64> = want.difference(&ok).copied().collect();
    println!(
        "{name}: listed {}, emitted ok {}, listed but not emitted {}, emitted but not listed {}",
        want.len(),
        want.intersection(&ok).count(),
        missing.len(),
        ok.difference(&want).count()
    );
    if missing.is_empty() {
        return Ok(());
    }
    for v in missing.iter().take(8) {
        println!(
            "  not emitted: 0x{v:x}: {}",
            why.get(v)
                .map(String::as_str)
                .unwrap_or("not in the report of ss-wasmgen")
        );
    }
    Err(format!(
        "ss-wasmgen did not emit the listed functions of {name} ({} of them)",
        missing.len()
    ))
}

fn leb(b: &[u8], i: &mut usize) -> Result<u64, String> {
    let mut r = 0u64;
    for n in 0..10u32 {
        let x = *b.get(*i).ok_or("truncated wasm")?;
        *i += 1;
        let payload = (x & 0x7f) as u64;
        if n == 9 && payload > 1 {
            return Err("wasm LEB128 value exceeds 64 bits".into());
        }
        r |= payload << (7 * n);
        if x & 0x80 == 0 {
            return Ok(r);
        }
    }
    Err("wasm LEB128 longer than 10 bytes".into())
}

#[derive(PartialEq, Eq)]
enum ImportKind {
    Function,
    FuncrefTable,
    Memory,
    Global,
    Other,
}

/// The imports of a wasm module as (module, name, kind), in import section order.
fn imports(b: &[u8]) -> Result<Vec<(String, String, ImportKind)>, String> {
    if b.len() < 8 || &b[..4] != b"\0asm" {
        return Err("not a wasm module".into());
    }
    let mut out = Vec::new();
    let mut i = 8;
    while i < b.len() {
        let sid = b[i];
        i += 1;
        let size = leb(b, &mut i)? as usize;
        let end = i + size;
        if sid == 2 {
            let n = leb(b, &mut i)?;
            for _ in 0..n {
                let name_of = |j: &mut usize| -> Result<String, String> {
                    let l = leb(b, j)? as usize;
                    let s = std::str::from_utf8(b.get(*j..*j + l).ok_or("truncated import")?)
                        .map_err(|e| e.to_string())?
                        .to_string();
                    *j += l;
                    Ok(s)
                };
                let module = name_of(&mut i)?;
                let name = name_of(&mut i)?;
                let kind = *b.get(i).ok_or("truncated import")?;
                i += 1;
                let kind = match kind {
                    0 => {
                        leb(b, &mut i)?;
                        ImportKind::Function
                    }
                    1 => {
                        let ty = *b.get(i).ok_or("truncated table import")?;
                        i += 1;
                        let flag = *b.get(i).ok_or("truncated import")?;
                        i += 1;
                        leb(b, &mut i)?;
                        if flag & 1 != 0 {
                            leb(b, &mut i)?;
                        }
                        if ty == 0x70 {
                            ImportKind::FuncrefTable
                        } else {
                            ImportKind::Other
                        }
                    }
                    2 => {
                        let flag = *b.get(i).ok_or("truncated import")?;
                        i += 1;
                        leb(b, &mut i)?;
                        if flag & 1 != 0 {
                            leb(b, &mut i)?;
                        }
                        ImportKind::Memory
                    }
                    3 => {
                        i += 2;
                        ImportKind::Global
                    }
                    4 => {
                        i += 1;
                        leb(b, &mut i)?;
                        ImportKind::Other
                    }
                    _ => return Err(format!("unknown import kind {kind}")),
                };
                out.push((module, name, kind));
            }
            return Ok(out);
        }
        i = end;
    }
    Ok(out)
}

fn function_imports(b: &[u8]) -> Result<Vec<(String, String)>, String> {
    Ok(imports(b)?
        .into_iter()
        .filter(|(_, _, kind)| *kind == ImportKind::Function)
        .map(|(m, n, _)| (m, n))
        .collect())
}

/// A section of a wasm module: its id, the offsets of its first byte and of its end, and its payload.
struct Section<'a> {
    id: u8,
    start: usize,
    end: usize,
    body: &'a [u8],
}

fn sections(b: &[u8]) -> Result<Vec<Section<'_>>, String> {
    if b.len() < 8 || &b[..4] != b"\0asm" {
        return Err("not a wasm module".into());
    }
    let mut out = Vec::new();
    let mut i = 8;
    while i < b.len() {
        let start = i;
        let id = b[i];
        i += 1;
        let size = leb(b, &mut i)? as usize;
        let end = i
            .checked_add(size)
            .filter(|&e| e <= b.len())
            .ok_or("truncated section")?;
        out.push(Section {
            id,
            start,
            end,
            body: &b[i..end],
        });
        i = end;
    }
    Ok(out)
}

/// The rest of a custom section after its name, when the name is `name` (the names section); None for any other custom section.
fn name_section(body: &[u8]) -> Result<Option<&[u8]>, String> {
    let mut i = 0;
    let n = leb(body, &mut i)? as usize;
    Ok(if body.get(i..i + n) == Some(&b"name"[..]) {
        Some(&body[i + n..])
    } else {
        None
    })
}

/// The names of the functions (the subsection 1 of the names section), by function index.
fn function_names(b: &[u8]) -> Result<BTreeMap<u32, String>, String> {
    let mut out = BTreeMap::new();
    for s in sections(b)? {
        let Some(mut rest) = (if s.id == 0 { name_section(s.body)? } else { None }) else {
            continue;
        };
        while !rest.is_empty() {
            let id = rest[0];
            let mut i = 1;
            let size = leb(rest, &mut i)? as usize;
            let sub = rest.get(i..i + size).ok_or("truncated name subsection")?;
            rest = &rest[i + size..];
            if id != 1 {
                continue;
            }
            let mut j = 0;
            for _ in 0..leb(sub, &mut j)? {
                let idx = leb(sub, &mut j)? as u32;
                let l = leb(sub, &mut j)? as usize;
                let name = std::str::from_utf8(sub.get(j..j + l).ok_or("truncated function name")?)
                    .map_err(|e| e.to_string())?;
                j += l;
                out.insert(idx, name.to_string());
            }
        }
    }
    Ok(out)
}

/// The kind, the guest VA and the name of a function name of the generator: `f_<va>` (a lifted function), `ia_<va>` (its adapter for an indirect call)
/// and `t_<va>` (its test adapter). wasm-opt renames a second function of the same name to `<name>_<n>` (the hybrid wrapper of a lifted function
/// has the name of the function, which is also the function's own name): the suffix is dropped. Any other name is a C function, kept as it is.
fn classify(name: &str) -> (&'static str, String, String) {
    for (prefix, kind) in [("f_", "f"), ("ia_", "ia"), ("t_", "t")] {
        if let Some(rest) = name.strip_prefix(prefix) {
            let hex = match rest.split_once('_') {
                Some((hex, n)) if !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) => hex,
                Some(_) => continue,
                None => rest,
            };
            if !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                return (kind, format!("0x{hex}"), format!("{prefix}{hex}"));
            }
        }
    }
    ("c", String::new(), name.to_string())
}

/// The table of the functions of a module (lift/out-app/gen/wasm-func-names.tsv): one line per function index, from the imports and then the defined functions,
/// with the kind (import, f, ia, t or c), the guest VA and the name. A defined function without a name in the names section is a c function named
/// unnamed_<index>: wasm-opt -Oz makes functions with none (the C part's, and some of the direct modules'), and some helpers of the generator have none.
/// The hybrid wrappers are named f_<va> by the generator (their export), so they are lifted code and not in this group.
fn names_table(b: &[u8]) -> Result<String, String> {
    let names = function_names(b)?;
    if names.is_empty() {
        return Err("the module has no function names (the names section is missing)".into());
    }
    let imports = function_imports(b)?;
    let mut defined = 0u64;
    for s in sections(b)? {
        if s.id == 3 {
            let mut i = 0;
            defined = leb(s.body, &mut i)?;
        }
    }
    let mut out = String::from("index\tkind\tva\tname\n");
    for idx in 0..imports.len() as u64 + defined {
        let (kind, va, name) = match imports.get(idx as usize) {
            Some((module, name)) => ("import", String::new(), format!("{module}.{name}")),
            None => match names.get(&(idx as u32)) {
                Some(name) => classify(name),
                None => ("c", String::new(), format!("unnamed_{idx}")),
            },
        };
        out.push_str(&format!("{idx}\t{kind}\t{va}\t{name}\n"));
    }
    Ok(out)
}

/// The module without its custom sections (name, producers, .debug_*, sourceMappingURL, external_debug_info ...): the shipped modules
/// have none, and the names are in the table of names_table, which is written from the module before this is called.
fn without_custom_sections(b: &[u8]) -> Result<Vec<u8>, String> {
    let secs = sections(b)?;
    let mut out = b[..8].to_vec();
    for s in secs {
        if s.id == 0 {
            continue;
        }
        out.extend_from_slice(&b[s.start..s.end]);
    }
    Ok(out)
}

/// Writes the table of the function names of `b` to `table` and the shipped module (without custom sections) to `wasm`; returns its size.
fn write_shipped_module(b: &[u8], table: &Path, wasm: &Path) -> Result<usize, String> {
    std::fs::write(table, names_table(b)?).map_err(|e| format!("{}: {e}", table.display()))?;
    let shipped = without_custom_sections(b)?;
    std::fs::write(wasm, &shipped).map_err(|e| format!("{}: {e}", wasm.display()))?;
    Ok(shipped.len())
}

/// The exports of a wasm module as (name, external kind): the kind is 0 for a function, 1 a table, 2 a memory and 3 a global (the export section).
fn export_kinds(b: &[u8]) -> Result<Vec<(String, u8)>, String> {
    let mut out = Vec::new();
    for s in sections(b)? {
        if s.id != 7 {
            continue;
        }
        let body = s.body;
        let mut i = 0;
        for _ in 0..leb(body, &mut i)? {
            let l = leb(body, &mut i)? as usize;
            let name = std::str::from_utf8(body.get(i..i + l).ok_or("truncated export")?)
                .map_err(|e| e.to_string())?
                .to_string();
            i += l;
            let kind = *body.get(i).ok_or("truncated export")?;
            i += 1;
            leb(body, &mut i)?;
            out.push((name, kind));
        }
    }
    Ok(out)
}

/// The names of the functions a wasm module exports (Issue #1342: what the C part's imports of a separate module must match).
fn function_exports(b: &[u8]) -> Result<Vec<String>, String> {
    Ok(export_kinds(b)?
        .into_iter()
        .filter(|(_, kind)| *kind == 0)
        .map(|(name, _)| name)
        .collect())
}

/// The link addresses of the C part that the modules read: the TLS offset of ss_ctx, the address of ss_teb and of ss_dispatch_hook. The C part exports them
/// (wasm-ld exports a TLS symbol as its offset from __tls_base and a data symbol as its address), and the modules import them as globals: the link map is no input.
pub const LINK_ADDR_EXPORTS: [&str; 3] = ["ss_ctx", "ss_teb", "ss_dispatch_hook"];

fn words(path: &str) -> Result<Vec<String>, String> {
    Ok(std::fs::read_to_string(path)
        .map_err(|e| format!("{path}: {e}"))?
        .split_whitespace()
        .map(str::to_string)
        .collect())
}

/// The results of `f` on the items, in the order of the items (Issue #1568: the modules are independent, so one worker per core takes the next
/// module). The first error stops the others, and it is the one returned.
fn par_map<T: Sync, R: Send>(items: &[T], f: impl Fn(&T) -> Result<R, String> + Sync) -> Result<Vec<R>, String> {
    let next = AtomicUsize::new(0);
    let results: Mutex<Vec<Option<R>>> = Mutex::new((0..items.len()).map(|_| None).collect());
    let failed: Mutex<Option<String>> = Mutex::new(None);
    // Cap concurrent ss-wasmgen/wasm-opt workers at 16 to avoid SMT/allocator thrashing on 32T+ CPUs while saturating 8-16 physical cores.
    let workers = std::thread::available_parallelism()
        .map_or(2, |n| n.get())
        .min(16)
        .min(items.len().max(1));
    std::thread::scope(|s| {
        for _ in 0..workers {
            s.spawn(|| loop {
                let index = next.fetch_add(1, Ordering::SeqCst);
                let Some(item) = items.get(index) else { break };
                match f(item) {
                    Ok(r) => {
                        results.lock().unwrap_or_else(|p| p.into_inner())[index] = Some(r);
                    }
                    Err(message) => {
                        *failed.lock().unwrap_or_else(|p| p.into_inner()) = Some(message);
                        next.store(items.len(), Ordering::SeqCst);
                        break;
                    }
                }
            });
        }
    });
    if let Some(message) = failed.into_inner().unwrap_or_else(|p| p.into_inner()) {
        return Err(message);
    }
    results
        .into_inner()
        .unwrap_or_else(|p| p.into_inner())
        .into_iter()
        .map(|r| r.ok_or_else(|| "a module has no result".to_string()))
        .collect()
}

fn is_nonempty_file(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|md| md.is_file() && md.len() > 0)
}

fn unlink_if_exists(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

fn link_or_copy(src: &Path, dst: &Path) -> Result<(), String> {
    unlink_if_exists(dst)?;
    if std::fs::hard_link(src, dst).is_err() {
        std::fs::copy(src, dst).map_err(|e| format!("{}: {e}", dst.display()))?;
    }
    Ok(())
}

fn store_cache_atomic(src: &Path, dst: &Path, tmp: &Path) {
    let _ = std::fs::remove_file(tmp);
    let stage = std::fs::hard_link(src, tmp).or_else(|_| std::fs::copy(src, tmp).map(|_| ()));
    if let Err(err) = stage.and_then(|()| std::fs::rename(tmp, dst)) {
        let _ = std::fs::remove_file(tmp);
        eprintln!("hybrid: failed to cache {}: {err}", dst.display());
    }
}

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
    0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
    0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
    0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
    0xc67178f2,
];

struct Sha256 {
    state: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_bytes: u64,
}

impl Sha256 {
    fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
            ],
            buf: [0u8; 64],
            buf_len: 0,
            total_bytes: 0,
        }
    }

    fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for (slot, &chunk) in w[..16].iter_mut().zip(block.as_chunks::<4>().0) {
            *slot = u32::from_be_bytes(chunk);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
        for (&k_i, &w_i) in SHA256_K.iter().zip(&w) {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = h.wrapping_add(s1).wrapping_add(ch).wrapping_add(k_i).wrapping_add(w_i);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (slot, delta) in state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
            *slot = slot.wrapping_add(delta);
        }
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_bytes = self.total_bytes.wrapping_add(data.len() as u64);
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buf;
                Self::compress(&mut self.state, &block);
                self.buf_len = 0;
            }
        }
        let (blocks, rest) = data.as_chunks::<64>();
        for block in blocks {
            Self::compress(&mut self.state, block);
        }
        if !rest.is_empty() {
            self.buf[..rest.len()].copy_from_slice(rest);
            self.buf_len = rest.len();
        }
    }

    fn finish_hex(mut self) -> String {
        let bit_len = self.total_bytes.wrapping_mul(8);
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            self.buf[self.buf_len..64].fill(0);
            let block = self.buf;
            Self::compress(&mut self.state, &block);
            self.buf_len = 0;
        }
        self.buf[self.buf_len..56].fill(0);
        self.buf[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.buf;
        Self::compress(&mut self.state, &block);
        let mut out = String::with_capacity(64);
        for word in self.state {
            use std::fmt::Write;
            let _ = write!(&mut out, "{word:08x}");
        }
        out
    }
}

/// Content-addressed signature of the `ss-wasmgen` executable (SHA-256 of its bytes, immune to `mtime` churn).
fn exe_sig_for_path(path: &Path) -> Result<String, String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("{}: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finish_hex())
}

fn is_hyb_cache_artifact(name: &str) -> bool {
    name.ends_with(".oz.wasm")
        || name.ends_with(".n.tsv")
        || name.rsplit('.').next().is_some_and(|ext| ext.starts_with("tmp"))
}

/// Removes unreferenced `.oz.wasm`, `.n.tsv`, and leftover `.tmp*` files from `cache_dir` after a full build succeeds.
fn prune_hyb_cache(cache_dir: &Path, active_stems: &BTreeSet<String>) -> usize {
    if active_stems.is_empty() {
        return 0;
    }
    let mut keep = BTreeSet::new();
    for stem in active_stems {
        keep.insert(format!("{stem}.oz.wasm"));
        keep.insert(format!("{stem}.n.tsv"));
    }
    let Ok(entries) = std::fs::read_dir(cache_dir) else {
        return 0;
    };
    let mut pruned = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        if !entry.file_type().is_ok_and(|ft| ft.is_file()) {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if is_hyb_cache_artifact(name) && !keep.contains(name) && std::fs::remove_file(&path).is_ok() {
            pruned += 1;
        }
    }
    pruned
}

fn run_tool(name: &str, prog: &str, args: &[String]) -> Result<(), String> {
    let st = Command::new(prog)
        .args(args)
        .status()
        .map_err(|e| format!("{name}: {prog}: {e}"))?;
    if st.success() {
        Ok(())
    } else {
        Err(format!("{name} failed ({st})"))
    }
}

pub fn run_n0(args: &[String]) -> ExitCode {
    match n0(args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("hybrid-n0: {e}");
            ExitCode::FAILURE
        }
    }
}

fn n0(args: &[String]) -> Result<(), String> {
    let o = opts(args)?;
    let modules = read_modules(req(&o, "modules")?)?;
    let lists = PathBuf::from(req(&o, "lists")?);
    let dll_dir = PathBuf::from(req(&o, "dll-dir")?);
    let work = PathBuf::from(req(&o, "work")?);
    let fixed = words(req(&o, "args")?)?;
    std::fs::create_dir_all(&work).map_err(|e| e.to_string())?;
    let imports = par_map(&modules, |m| -> Result<Vec<String>, String> {
        let Some(want) = list_of(&lists, &m.name)? else {
            return Ok(Vec::new());
        };
        let list_path = lists.join(format!("lowered-{}.txt", m.name));
        let out = work.join(format!("n0-{}.wasm", m.name));
        let report = work.join(format!("n0-{}.tsv", m.name));
        compile_module(m, &dll_dir, &fixed, Some(&list_path), &out, &report)?;
        check_listed(&m.name, &want, &report)?;
        let mut c_names = Vec::new();
        for (module, name) in function_imports(&std::fs::read(&out).map_err(|e| e.to_string())?)? {
            if module == "c" {
                c_names.push(name);
            }
        }
        Ok(c_names)
    })?;
    let mut used: BTreeSet<String> = imports.into_iter().flatten().collect();
    // Separate modules with --xmod-dispatch call c.ss_hyb_slice for progress counting even if a module has no typed indirect calls.
    used.insert("ss_hyb_slice".to_string());
    used.extend(LINK_ADDR_EXPORTS.map(str::to_string));
    let rsp = req(&o, "out-rsp")?;
    // Issue #1342: a name the link wraps (--wrap, link.rsp) is defined as __wrap_<name>; the export of that wrapper lets a separate module's import reach it (xmod.ts)
    let text: String = used
        .iter()
        .map(|n| format!("-Wl,--export-if-defined={n}\n-Wl,--export-if-defined=__wrap_{n}\n"))
        .collect();
    std::fs::write(rsp, text).map_err(|e| format!("{rsp}: {e}"))?;
    println!("exports.rsp: {} names", used.len());
    Ok(())
}

pub fn run(args: &[String]) -> ExitCode {
    match hybrid(args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("hybrid: {e}");
            ExitCode::FAILURE
        }
    }
}

/// The names of the external kinds by their byte in the import and export sections (0 function, 1 table, 2 memory, 3 global), for the errors of check_separate_module.
const EXTERNAL_KINDS: [&str; 4] = ["function", "table", "memory", "global"];

/// A separate module imports the C part's functions, memory and globals (the link addresses ss_ctx, ss_teb and ss_dispatch_hook, and __tls_base) and exports xmod_call
/// to be registered in the engine's table. Each import of module c must be an export of the C part with its name and its kind (a function may be the link wrapper
/// __wrap_<name>): the engine supplies exactly these (app/src/engine/xmod.ts), so a missing one is an error here, not a plugin that does not load.
fn check_separate_module(name: &str, b: &[u8], c_exports: &BTreeSet<(String, u8)>) -> Result<(), String> {
    for (m, n, kind) in imports(b)? {
        if m != "c" {
            return Err(format!("the separate module {name} imports {m}.{n}: a separate module imports only the C part (module c), so no call reaches another separate module"));
        }
        let ext = match kind {
            ImportKind::Function => 0,
            ImportKind::FuncrefTable => 1,
            ImportKind::Memory => 2,
            ImportKind::Global => 3,
            ImportKind::Other => {
                return Err(format!(
                    "the separate module {name} imports c.{n}, of a kind that the C part does not export"
                ));
            }
        };
        let wrapped = ext == 0 && c_exports.contains(&(format!("__wrap_{n}"), 0));
        if !c_exports.contains(&(n.clone(), ext)) && !wrapped {
            return Err(format!(
                "the separate module {name} imports c.{n} ({}), which the C part does not export",
                EXTERNAL_KINDS[ext as usize]
            ));
        }
    }
    if !function_exports(b)?.iter().any(|n| n == "xmod_call") {
        return Err(format!("the separate module {name} does not export xmod_call"));
    }
    Ok(())
}

/// Whether the image has except landings (ss_decode::seh): such a direct module exports its SEH body dispatch.
fn has_seh_landings(path: &Path) -> Result<bool, String> {
    let data = std::fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    seh_landings_in(&data, &path.display().to_string()).map_err(|e| format!("{}: {e}", path.display()))
}

fn seh_landings_in(data: &[u8], name: &str) -> Result<bool, String> {
    let pe = ss_pe::Pe::parse(data).map_err(|e| e.to_string())?;
    let seh = ss_decode::seh::landings(&pe)?;
    for h in &seh.skipped_handlers {
        eprintln!("warning: {name}: handler {h:#x} is neither a Delphi nor an MSVC scope table; its tables give no except landings");
    }
    Ok(!seh.by_func.is_empty())
}

/// The only plugin-call import is the funcref table. The C and router edges must be resolved by the merge.
fn check_merged_imports(b: &[u8]) -> Result<(), String> {
    let mut tables = 0;
    let mut functions = 0;
    for (m, n, kind) in imports(b)? {
        if m == "env" && n == "ss_xmod_table" && kind == ImportKind::FuncrefTable {
            tables += 1;
            continue;
        }
        if m == "c"
            || m == "xmod"
            || ((m == "env" || m.starts_with('d'))
                && (n.starts_with("f_")
                    || n.starts_with("direct_call_")
                    || n.starts_with("direct_seh_body_")
                    || n.starts_with("ss_xmod_")))
        {
            return Err(format!("the merged module still imports {m}.{n}"));
        }
        if kind == ImportKind::Function {
            functions += 1;
        }
    }
    if tables != 1 {
        return Err(format!("expected one env.ss_xmod_table funcref import, found {tables}"));
    }
    println!("hybrid imports: {functions} host functions, 1 xmod funcref table, 0 xmod functions");
    Ok(())
}

fn hybrid(args: &[String]) -> Result<(), String> {
    let o = opts(args)?;
    let modules = read_modules(req(&o, "modules")?)?;
    let lists: Option<PathBuf> = o.get("lists").map(PathBuf::from);
    let dll_dir = PathBuf::from(req(&o, "dll-dir")?);
    let work = PathBuf::from(req(&o, "work")?);
    let fixed = words(req(&o, "args")?)?;
    let c_part = req(&o, "c-part")?;
    let out = PathBuf::from(req(&o, "out")?);
    let opt_bin = req(&o, "wasm-opt")?;
    let opt_args = words(req(&o, "wasm-opt-args")?)?;
    let merge_bin = req(&o, "wasm-merge")?;
    let mut features = words(req(&o, "features")?)?;
    features.push("-g".into());
    let dir = work.join("dir");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    for entry in std::fs::read_dir(&dir).map_err(|e| format!("{}: {e}", dir.display()))? {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with("n-") && n.ends_with(".tsv"))
            && path.is_file()
        {
            std::fs::remove_file(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        }
    }
    // the offsets in ss_ctx and the link addresses (c.ss_ctx, c.ss_teb, c.ss_dispatch_hook: the exports of the C part) keep the code of each module the same
    let mut extra: Vec<String> = vec![
        "--teb".into(),
        "--tls-ctx".into(),
        "--hybrid-mx".into(),
        "0x340".into(),
        "0x300".into(),
        "--hybrid-progress".into(),
        "0x348".into(),
        "--hybrid-dispatch".into(),
        "0x350".into(),
        "0x358".into(),
    ];
    extra.extend(fixed);
    // Issue #1342: the modules of --separate are not merged. Each is written to --separate-dir as <DLL stem>.wasm, and the page
    // instantiates it at the guest's first LoadLibrary of the module (app/src/engine/xmod.ts). Its C imports are the engine's exports.
    let separate: BTreeSet<String> = o
        .get("separate")
        .map(|s| s.split(',').filter(|n| !n.is_empty()).map(str::to_string).collect())
        .unwrap_or_default();
    let sep_dir = PathBuf::from(o.get("separate-dir").map(String::as_str).unwrap_or("."));
    // Content-addressed per-module cache (keyed by ss-wasmgen exe SHA-256 + DLL + args + referenced sidecar files + wasm-opt args).
    let cache_dir = work.join("cache");
    std::fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;
    let exe_path = std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
    let exe_sig = exe_sig_for_path(&exe_path)?;
    let hash_file = |h1: &mut u64, h2: &mut u64, path: &Path| {
        use std::io::{Read, Seek, SeekFrom};
        let mut feed = |b: &[u8]| {
            for &x in b {
                *h1 = (*h1 ^ x as u64).wrapping_mul(0x100000001b3);
                *h2 = (*h2 ^ x as u64).wrapping_mul(0x9e3779b97f4a7c15);
                *h2 = h2.rotate_left(13);
            }
        };
        if let Ok(md) = std::fs::metadata(path) {
            let len = md.len();
            feed(&len.to_le_bytes());
            if len <= 2 * 1024 * 1024 {
                if let Ok(data) = std::fs::read(path) {
                    feed(&data);
                }
            } else if let Ok(mut f) = std::fs::File::open(path) {
                let mut buf = vec![0u8; 65536];
                if let Ok(n) = f.read(&mut buf) {
                    feed(&buf[..n]);
                }
                if f.seek(SeekFrom::End(-65536)).is_ok() {
                    if let Ok(n) = f.read(&mut buf) {
                        feed(&buf[..n]);
                    }
                }
            }
        }
    };
    let hash_str = |h1: &mut u64, h2: &mut u64, s: &str| {
        for &x in s.as_bytes() {
            *h1 = (*h1 ^ x as u64).wrapping_mul(0x100000001b3);
            *h2 = (*h2 ^ x as u64).wrapping_mul(0x9e3779b97f4a7c15);
            *h2 = h2.rotate_left(13);
        }
        *h1 ^= 0xff;
        *h2 ^= 0xff;
    };
    // Issue #1568: each module's steps (its ss-wasmgen, its wasm-opt -Oz, its separate file) run on the workers; the results are taken in the order of the modules
    let built_modules = par_map(&modules, |m| -> Result<Option<Built>, String> {
        let raw = dir.join(format!("n-{}.wasm", m.name));
        let oz = dir.join(format!("n-{}.oz.wasm", m.name));
        let report = dir.join(format!("n-{}.tsv", m.name));
        let is_sep = separate.contains(&m.name);
        let mut mod_extra = extra.clone();
        let mut mod_opt_args = opt_args.clone();
        if m.name == "dsp" || m.name == "elastique_x64.dll" {
            for a in &mut mod_opt_args {
                if a == "-O2" {
                    *a = "-O3".into();
                }
            }
        }
        let cache_stem = if let Some(lists_dir) = &lists {
            let Some(want) = list_of(lists_dir, &m.name)? else {
                return Ok(None);
            };
            let list_path = lists_dir.join(format!("lowered-{}.txt", m.name));
            if is_sep {
                mod_extra.push("--xmod-dispatch".into());
            }
            unlink_if_exists(&report)?;
            compile_module(m, &dll_dir, &mod_extra, Some(&list_path), &raw, &report)?;
            check_listed(&m.name, &want, &report)?;
            let mut argv = mod_opt_args;
            argv.extend(["-o".into(), oz.display().to_string(), raw.display().to_string()]);
            unlink_if_exists(&oz)?;
            run_tool(&format!("wasm-opt of the direct module {}", m.name), opt_bin, &argv)?;
            None
        } else {
            if is_sep {
                mod_extra.push("--xmod-dispatch".into());
            } else {
                mod_extra.extend(["--dispatch-export".into(), format!("direct_call_{}", m.name)]);
                if has_seh_landings(&dll_dir.join(&m.pe))? {
                    mod_extra.extend(["--seh-export".into(), format!("direct_seh_body_{}", m.name)]);
                }
            }
            let (mut h1, mut h2) = (0xcbf29ce484222325u64, 0x84222325cbf29ce4u64);
            hash_str(&mut h1, &mut h2, &exe_sig);
            hash_str(&mut h1, &mut h2, &m.name);
            hash_str(&mut h1, &mut h2, &m.pe);
            hash_file(&mut h1, &mut h2, &dll_dir.join(&m.pe));
            for a in m.args.iter().chain(mod_extra.iter()).chain(mod_opt_args.iter()) {
                hash_str(&mut h1, &mut h2, a);
                let p = Path::new(a);
                if p.is_file() {
                    hash_file(&mut h1, &mut h2, p);
                }
            }
            let cache_stem = format!("{}-{:016x}{:016x}", m.name, h1, h2);
            let cache_oz = cache_dir.join(format!("{cache_stem}.oz.wasm"));
            let cache_report = cache_dir.join(format!("{cache_stem}.n.tsv"));
            if is_nonempty_file(&cache_oz) && is_nonempty_file(&cache_report) {
                link_or_copy(&cache_oz, &oz)?;
                link_or_copy(&cache_report, &report)?;
            } else {
                unlink_if_exists(&report)?;
                compile_module(m, &dll_dir, &mod_extra, None, &raw, &report)?;
                let mut argv = mod_opt_args;
                argv.extend(["-o".into(), oz.display().to_string(), raw.display().to_string()]);
                unlink_if_exists(&oz)?;
                run_tool(&format!("wasm-opt of the direct module {}", m.name), opt_bin, &argv)?;
                let pid = std::process::id();
                let tmp_oz = cache_dir.join(format!("{cache_stem}.{pid}.oz.tmp"));
                let tmp_report = cache_dir.join(format!("{cache_stem}.{pid}.n.tmp"));
                store_cache_atomic(&oz, &cache_oz, &tmp_oz);
                store_cache_atomic(&report, &cache_report, &tmp_report);
            }
            Some(cache_stem)
        };
        if !is_sep {
            return Ok(Some(Built {
                oz,
                separated: None,
                cache_stem,
            }));
        }
        let stem = Path::new(&m.pe)
            .file_stem()
            .and_then(|s| s.to_str())
            .ok_or_else(|| format!("no file stem in {}", m.pe))?;
        std::fs::create_dir_all(&sep_dir).map_err(|e| format!("{}: {e}", sep_dir.display()))?;
        let dst = sep_dir.join(format!("{stem}.wasm"));
        // the shipped module has no custom sections (as the engine); its names are the table wasm-func-names-<module>.tsv of the work directory
        let bytes = std::fs::read(&oz).map_err(|e| format!("{}: {e}", oz.display()))?;
        write_shipped_module(&bytes, &work.join(format!("wasm-func-names-{}.tsv", m.name)), &dst)?;
        Ok(Some(Built {
            oz,
            separated: Some(dst),
            cache_stem,
        }))
    })?;
    let mut ins: Vec<(PathBuf, String)> = Vec::new();
    let mut separated: Vec<PathBuf> = Vec::new();
    let mut built: BTreeSet<String> = BTreeSet::new();
    let mut active_stems: BTreeSet<String> = BTreeSet::new();
    for (m, module) in modules.iter().zip(built_modules) {
        let Some(module) = module else { continue };
        if let Some(stem) = module.cache_stem {
            active_stems.insert(stem);
        }
        match module.separated {
            Some(dst) => {
                separated.push(dst);
                built.insert(m.name.clone());
            }
            None => ins.push((module.oz, format!("d{}", m.name))),
        }
    }
    if let Some(name) = separate.difference(&built).next() {
        return Err(format!("separate module {name} is not a module with a list"));
    }
    let merged = work.join("merged.wasm");
    let router = work.join("xmod.wat");
    std::fs::write(&router, include_str!("xmod.wat")).map_err(|e| format!("{}: {e}", router.display()))?;
    let router = router.display().to_string();
    if lists.is_none() {
        let mut argv = features;
        argv.push("--rename-export-conflicts".into());
        for (p, n) in &ins {
            argv.push(p.display().to_string());
            argv.push(n.clone());
        }
        argv.push(c_part.to_string());
        argv.push("c".into());
        argv.extend([router, "xmod".into()]);
        argv.extend(["-o".into(), merged.display().to_string()]);
        run_tool("wasm-merge of direct modules and C part", merge_bin, &argv)?;
    } else {
        let direct = work.join("direct.wasm");
        let mut argv = features.clone();
        argv.push("--rename-export-conflicts".into());
        for (p, n) in &ins {
            argv.push(p.display().to_string());
            argv.push(n.clone());
        }
        argv.extend(["-o".into(), direct.display().to_string()]);
        run_tool("wasm-merge of the direct modules", merge_bin, &argv)?;
        let mut argv = features;
        argv.extend([
            "--rename-export-conflicts".into(),
            direct.display().to_string(),
            "env".into(),
            c_part.to_string(),
            "c".into(),
            router,
            "xmod".into(),
            "-o".into(),
            merged.display().to_string(),
        ]);
        run_tool("wasm-merge into the C part", merge_bin, &argv)?;
    }
    let bytes = std::fs::read(&merged).map_err(|e| e.to_string())?;
    check_merged_imports(&bytes)?;
    let c_exports: BTreeSet<(String, u8)> =
        export_kinds(&std::fs::read(c_part).map_err(|e| format!("{c_part}: {e}"))?)?
            .into_iter()
            .collect();
    for dst in &separated {
        let b = std::fs::read(dst).map_err(|e| format!("{}: {e}", dst.display()))?;
        check_separate_module(&dst.display().to_string(), &b, &c_exports)?;
    }
    let shipped_bytes = write_shipped_module(&bytes, &work.join(FUNC_NAMES), &out)?;
    if lists.is_none() {
        let pruned = prune_hyb_cache(&cache_dir, &active_stems);
        if pruned > 0 {
            println!(
                "hybrid: pruned {pruned} stale cache file(s) from {}",
                cache_dir.display()
            );
        }
    }
    println!(
        "hybrid: {} bytes, {} direct modules, {} separate modules, the function names in {}",
        shipped_bytes,
        ins.len(),
        separated.len(),
        work.join(FUNC_NAMES).display()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leb128_reads_at_most_64_bits_and_rejects_longer_or_wider_values() {
        let mut i = 0;
        let max = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01];
        assert_eq!(leb(&max, &mut i), Ok(u64::MAX));
        assert_eq!(i, 10);

        let mut i = 0;
        assert!(leb(&[0x80; 11], &mut i).is_err());
        let mut i = 0;
        assert!(leb(&[0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02], &mut i).is_err());
        let mut i = 0;
        assert!(leb(
            &[0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x81, 0x00],
            &mut i
        )
        .is_err());
        let mut i = 0;
        assert!(leb(&[0x80, 0x80], &mut i).is_err());
        let mut i = 0;
        assert_eq!(leb(&[0xe5, 0x8e, 0x26], &mut i), Ok(624485));
        assert_eq!(i, 3);
    }

    #[test]
    fn function_imports_are_read_in_order_with_their_modules() {
        let b: Vec<u8> = [
            b"\0asm\x01\0\0\0".as_slice(),
            &[0x02, 0x16, 0x02],
            &[0x01, b'c', 0x02, b'f', b'1', 0x00, 0x00],
            &[
                0x03, b'e', b'n', b'v', 0x06, b'm', b'e', b'm', b'o', b'r', b'y', 0x02, 0x00, 0x01,
            ],
        ]
        .concat();
        assert_eq!(function_imports(&b).unwrap(), vec![("c".to_string(), "f1".to_string())]);
    }

    fn sec(id: u8, body: &[u8]) -> Vec<u8> {
        [&[id, body.len() as u8][..], body].concat()
    }

    /// A module with one type (no parameters, no results), the function imports `imports` (module, name), and the function exports `exports`.
    fn module_with(imports: &[(&str, &str)], exports: &[&str]) -> Vec<u8> {
        let mut imp = vec![imports.len() as u8];
        for (m, n) in imports {
            imp.extend(
                [
                    &[m.len() as u8][..],
                    m.as_bytes(),
                    &[n.len() as u8][..],
                    n.as_bytes(),
                    &[0, 0],
                ]
                .concat(),
            );
        }
        let mut exp = vec![exports.len() as u8];
        for n in exports {
            exp.extend([&[n.len() as u8][..], n.as_bytes(), &[0, 0]].concat());
        }
        [
            &b"\0asm\x01\0\0\0"[..],
            &sec(1, &[1, 0x60, 0, 0]),
            &sec(2, &imp),
            &sec(7, &exp),
        ]
        .concat()
    }

    #[test]
    fn the_merged_module_imports_only_a_funcref_table_for_separate_calls() {
        let table = |ty| {
            [
                &b"\0asm\x01\0\0\0"[..],
                &sec(2, &[&b"\x01\x03env\x0dss_xmod_table\x01"[..], &[ty, 0, 1]].concat()),
            ]
            .concat()
        };
        assert_eq!(check_merged_imports(&table(0x70)), Ok(()));
        assert!(check_merged_imports(&table(0x6f)).is_err());
        assert!(check_merged_imports(&module_with(&[], &[])).is_err());
        let old = module_with(&[("env", "ss_xmod_dispatch_imp")], &[]);
        assert!(check_merged_imports(&old).is_err());
        let unresolved = module_with(&[("xmod", "ss_xmod_route")], &[]);
        assert!(check_merged_imports(&unresolved).is_err());
        let lifted = module_with(&[("env", "f_40")], &[]);
        assert_eq!(
            check_merged_imports(&lifted),
            Err("the merged module still imports env.f_40".to_string())
        );
        let direct = module_with(&[("dfle", "direct_seh_body_fle")], &[]);
        assert!(check_merged_imports(&direct).is_err());
    }

    /// A module whose imports and exports are of any external kind (0 function, 1 table, 2 memory, 3 global), each with the minimal descriptor of its kind.
    fn module_with_kinds(imports: &[(&str, &str, u8)], exports: &[(&str, u8)]) -> Vec<u8> {
        let mut imp = vec![imports.len() as u8];
        for (m, n, kind) in imports {
            let desc: &[u8] = match kind {
                0 => &[0],
                1 => &[0x70, 0, 1],
                2 => &[0, 1],
                _ => &[0x7f, 0],
            };
            imp.extend(
                [
                    &[m.len() as u8][..],
                    m.as_bytes(),
                    &[n.len() as u8][..],
                    n.as_bytes(),
                    &[*kind],
                    desc,
                ]
                .concat(),
            );
        }
        let mut exp = vec![exports.len() as u8];
        for (n, kind) in exports {
            exp.extend([&[n.len() as u8][..], n.as_bytes(), &[*kind, 0]].concat());
        }
        [
            &b"\0asm\x01\0\0\0"[..],
            &sec(1, &[1, 0x60, 0, 0]),
            &sec(2, &imp),
            &sec(7, &exp),
        ]
        .concat()
    }

    #[test]
    fn a_separate_module_exports_xmod_call_and_imports_only_the_c_part() {
        let c_exports: BTreeSet<(String, u8)> = [("ss_hyb_slice".to_string(), 0)].into();
        let accepted = module_with(&[("c", "ss_hyb_slice")], &["xmod_call"]);
        assert_eq!(check_separate_module("fruity.wasm", &accepted, &c_exports), Ok(()));
        let without_call = module_with(&[("c", "ss_hyb_slice")], &["f_40"]);
        assert_eq!(
            check_separate_module("fruity.wasm", &without_call, &c_exports),
            Err("the separate module fruity.wasm does not export xmod_call".to_string())
        );
        let other_module = module_with(&[("d", "direct_call_x")], &["xmod_call"]);
        assert!(check_separate_module("fruity.wasm", &other_module, &c_exports).is_err());
        let missing = module_with(&[("c", "missing")], &["xmod_call"]);
        assert!(check_separate_module("fruity.wasm", &missing, &c_exports).is_err());
    }

    #[test]
    fn a_separate_module_imports_the_c_globals_and_memory_only_as_the_c_part_exports_them() {
        let c_exports: BTreeSet<(String, u8)> = [
            ("ss_hyb_slice", 0),
            ("__tls_base", 3),
            ("ss_ctx", 3),
            ("ss_teb", 3),
            ("ss_dispatch_hook", 3),
            ("memory", 2),
        ]
        .map(|(n, k)| (n.to_string(), k))
        .into();
        let linked = module_with_kinds(
            &[
                ("c", "ss_hyb_slice", 0),
                ("c", "__tls_base", 3),
                ("c", "ss_ctx", 3),
                ("c", "ss_teb", 3),
                ("c", "ss_dispatch_hook", 3),
                ("c", "memory", 2),
            ],
            &[("xmod_call", 0)],
        );
        assert_eq!(check_separate_module("fruity.wasm", &linked, &c_exports), Ok(()));

        let without_ctx: BTreeSet<(String, u8)> = c_exports.iter().filter(|(n, _)| n != "ss_ctx").cloned().collect();
        assert_eq!(
            check_separate_module("fruity.wasm", &linked, &without_ctx),
            Err(
                "the separate module fruity.wasm imports c.ss_ctx (global), which the C part does not export"
                    .to_string()
            )
        );
        let ctx_as_function: BTreeSet<(String, u8)> = c_exports
            .iter()
            .map(|(n, k)| if n == "ss_ctx" { (n.clone(), 0) } else { (n.clone(), *k) })
            .collect();
        assert!(check_separate_module("fruity.wasm", &linked, &ctx_as_function).is_err());
        let without_memory: BTreeSet<(String, u8)> = c_exports.iter().filter(|(n, _)| n != "memory").cloned().collect();
        assert!(check_separate_module("fruity.wasm", &linked, &without_memory).is_err());
        let from_env = module_with_kinds(&[("env", "__tls_base", 3)], &[("xmod_call", 0)]);
        assert!(check_separate_module("fruity.wasm", &from_env, &c_exports).is_err());
        let call_only = module_with_kinds(&[("c", "ss_hyb_slice", 0)], &[("xmod_call", 0)]);
        assert_eq!(check_separate_module("fruity.wasm", &call_only, &c_exports), Ok(()));
    }

    #[test]
    fn names_table_lists_every_function_and_all_custom_sections_are_dropped() {
        let sub: Vec<u8> = [&[2u8, 1, 4][..], b"f_40", &[2, 17][..], b"ss_progress_slice"].concat();
        let names = sec(0, &[&[4u8][..], b"name", &[1, sub.len() as u8][..], &sub].concat());
        let custom = |name: &[u8]| sec(0, &[&[name.len() as u8][..], name, &[0, 1]].concat());
        let imp = sec(2, &[&[1u8, 1][..], b"c", &[2], b"f1", &[0, 0]].concat());
        let module = [
            &b"\0asm\x01\0\0\0"[..],
            &sec(1, &[1, 0x60, 0, 0]),
            &imp,
            &sec(3, &[2, 0, 0]),
            &names,
            &custom(b"producers"),
            &custom(b".debug_info"),
            &custom(b"sourceMappingURL"),
            &custom(b"external_debug_info"),
        ]
        .concat();
        let table = names_table(&module).unwrap();
        assert_eq!(
            table,
            "index\tkind\tva\tname\n0\timport\t\tc.f1\n1\tf\t0x40\tf_40\n2\tc\t\tss_progress_slice\n"
        );
        assert_eq!(
            without_custom_sections(&module).unwrap(),
            [
                &b"\0asm\x01\0\0\0"[..],
                &sec(1, &[1, 0x60, 0, 0]),
                &imp,
                &sec(3, &[2, 0, 0])
            ]
            .concat()
        );
    }

    #[test]
    fn the_shipped_module_keeps_its_code_and_loses_every_custom_section() {
        let code = sec(10, &[1, 2, 0, 0x0b]);
        let module = [
            &b"\0asm\x01\0\0\0"[..],
            &sec(3, &[1, 0]),
            &code,
            &sec(0, &[1, b'x', 0, 0]),
        ]
        .concat();
        let shipped = without_custom_sections(&module).unwrap();
        assert_eq!(shipped, [&b"\0asm\x01\0\0\0"[..], &sec(3, &[1, 0]), &code].concat());
        assert!(sections(&shipped).unwrap().iter().all(|s| s.id != 0));
    }

    #[test]
    fn a_defined_function_without_a_name_is_a_c_function_named_by_its_index() {
        let sub: Vec<u8> = [&[1u8, 1, 4][..], b"f_40"].concat();
        let names = sec(0, &[&[4u8][..], b"name", &[1, sub.len() as u8][..], &sub].concat());
        let module = [
            &b"\0asm\x01\0\0\0"[..],
            &sec(1, &[1, 0x60, 0, 0]),
            &sec(3, &[2, 0, 0]),
            &names,
        ]
        .concat();
        assert_eq!(
            names_table(&module).unwrap(),
            "index\tkind\tva\tname\n0\tc\t\tunnamed_0\n1\tf\t0x40\tf_40\n"
        );
    }

    #[test]
    fn a_name_that_wasm_opt_renamed_keeps_its_lift_name() {
        let sub: Vec<u8> = [&[2u8, 0, 4][..], b"f_40", &[1, 9][..], b"f_40_5688"].concat();
        let names = sec(0, &[&[4u8][..], b"name", &[1, sub.len() as u8][..], &sub].concat());
        let module = [
            &b"\0asm\x01\0\0\0"[..],
            &sec(1, &[1, 0x60, 0, 0]),
            &sec(3, &[2, 0, 0]),
            &names,
        ]
        .concat();
        assert_eq!(
            names_table(&module).unwrap(),
            "index\tkind\tva\tname\n0\tf\t0x40\tf_40\n1\tf\t0x40\tf_40\n"
        );
    }

    /// Issue #1395: a module row's arguments are its row's (the `--rva-tables FILE` of a plugin row is one argument pair, as the row gives it).
    #[test]
    fn the_module_rows_keep_the_arguments_of_their_row_and_the_rva_table_pair() {
        let m = modules_of("effects.x.x_x64.dll\teffects.x.x_x64.6800000.dll\t--pdata --reloc-seeds --rva-tables lift/plugins/x/rva-tables.txt\n").unwrap();
        assert_eq!(m[0].pe, "effects.x.x_x64.6800000.dll");
        assert_eq!(
            m[0].args,
            [
                "--pdata",
                "--reloc-seeds",
                "--rva-tables",
                "lift/plugins/x/rva-tables.txt"
            ]
        );
    }

    #[test]
    fn function_exports_are_the_function_entries_of_the_export_section() {
        let b: Vec<u8> = [
            b"\0asm\x01\0\0\0".as_slice(),
            &[
                0x07, 0x0b, 0x02, 0x03, b'f', b'_', b'1', 0x00, 0x00, 0x01, b'm', 0x02, 0x00,
            ],
        ]
        .concat();
        assert_eq!(function_exports(&b).unwrap(), vec!["f_1".to_string()]);
    }

    /// Minimal synthetic PE32+ with one .text function (ret) and .pdata entry at RVA 0x1000, image base 0x400000.
    fn synthetic_pe(code: &[u8]) -> Vec<u8> {
        let mut b = vec![0u8; 0xc00];
        let w16 = |buf: &mut [u8], o: usize, v: u16| buf[o..o + 2].copy_from_slice(&v.to_le_bytes());
        let w32 = |buf: &mut [u8], o: usize, v: u32| buf[o..o + 4].copy_from_slice(&v.to_le_bytes());
        let w64 = |buf: &mut [u8], o: usize, v: u64| buf[o..o + 8].copy_from_slice(&v.to_le_bytes());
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
        w64(&mut b, opt + 24, 0x400000);
        w32(&mut b, opt + 32, 0x1000);
        w32(&mut b, opt + 36, 0x200);
        w32(&mut b, opt + 56, 0x3000);
        w32(&mut b, opt + 60, 0x400);
        w16(&mut b, opt + 68, 3);
        w32(&mut b, opt + 108, 16);
        w32(&mut b, opt + 112 + 3 * 8, 0x2000);
        w32(&mut b, opt + 112 + 3 * 8 + 4, 12);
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
        b[0x400..0x400 + code.len()].copy_from_slice(code);
        w32(&mut b, 0x800, 0x1000);
        w32(&mut b, 0x804, 0x1000 + code.len() as u32);
        w32(&mut b, 0x808, 0x2100);
        b[0x900..0x904].copy_from_slice(&[1, 0, 0, 0]);
        b
    }

    /// `synthetic_pe` whose one function [0x1000, 0x1010) names `handler` (no RVA is given to the lift) and has the scope table `scopes`.
    fn synthetic_pe_with_scopes(handler: u32, scopes: &[[u32; 4]]) -> Vec<u8> {
        let mut b = synthetic_pe(&[0xcc; 16]);
        b[0x900] = 0x09;
        b[0x904..0x908].copy_from_slice(&handler.to_le_bytes());
        b[0x908..0x90c].copy_from_slice(&(scopes.len() as u32).to_le_bytes());
        for (i, s) in scopes.iter().enumerate() {
            for (j, v) in s.iter().enumerate() {
                let o = 0x90c + 16 * i + 4 * j;
                b[o..o + 4].copy_from_slice(&v.to_le_bytes());
            }
        }
        // a filter at RVA 0x1200 (in .text) that starts with code bytes (sub rsp, 28h)
        b[0x600..0x604].copy_from_slice(&[0x48, 0x83, 0xec, 0x28]);
        b
    }

    #[test]
    fn an_msvc_except_landing_makes_the_module_export_its_seh_body() {
        let filter = synthetic_pe_with_scopes(0x1800, &[[0x1000, 0x1008, 0x1200, 0x1004]]);
        assert_eq!(seh_landings_in(&filter, "synthetic"), Ok(true));
        let execute = synthetic_pe_with_scopes(0x1800, &[[0x1000, 0x1008, 1, 0x1004]]);
        assert_eq!(seh_landings_in(&execute, "synthetic"), Ok(true));
    }

    #[test]
    fn a_delphi_except_landing_makes_the_module_export_its_seh_body() {
        let bare = synthetic_pe_with_scopes(0x1800, &[[0x1000, 0x1008, 2, 0x1004]]);
        assert_eq!(seh_landings_in(&bare, "synthetic"), Ok(true));
    }

    #[test]
    fn a_finally_only_or_non_scope_handler_gives_no_export() {
        let finally = synthetic_pe_with_scopes(0x1800, &[[0x1000, 0x1008, 0, 0x1000]]);
        assert_eq!(seh_landings_in(&finally, "synthetic"), Ok(false));
        let mut cxx = synthetic_pe_with_scopes(0x1800, &[[0x1000, 0x1008, 2, 0x1004]]);
        cxx[0x908..0x90c].copy_from_slice(&0x1993_0522u32.to_le_bytes());
        assert_eq!(seh_landings_in(&cxx, "synthetic"), Ok(false));
    }

    fn count_report_ok(text: &str) -> (usize, usize) {
        let mut ok = 0;
        let mut total = 0;
        for line in text.lines().skip(1) {
            if line.is_empty() {
                continue;
            }
            total += 1;
            if line.split('\t').nth(7) == Some("ok") {
                ok += 1;
            }
        }
        (ok, total)
    }

    #[cfg(unix)]
    #[test]
    fn hybrid_cache_restores_per_module_report_and_regenerates_stale_entries_without_report() {
        use std::os::unix::fs::PermissionsExt;

        struct Cleanup(PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../..")
            .join(format!(".tmp-ss-wasmgen-hyb-cache-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let _cleanup = Cleanup(root.clone());
        let dll_dir = root.join("dll");
        let work = root.join("work");
        let bin_dir = root.join("bin");
        std::fs::create_dir_all(&dll_dir).unwrap();
        std::fs::create_dir_all(&work).unwrap();
        std::fs::create_dir_all(&bin_dir).unwrap();

        // Simple x86-64 function: mov eax, 42; ret
        let pe = synthetic_pe(&[0xb8, 0x2a, 0x00, 0x00, 0x00, 0xc3]);
        std::fs::write(dll_dir.join("m1.dll"), &pe).unwrap();

        let modules_file = root.join("modules.tsv");
        std::fs::write(&modules_file, "m1\tm1.dll\t--pdata\n").unwrap();

        let c_imports = root.join("c-imports.txt");
        std::fs::write(&c_imports, "").unwrap();

        let fixed_args = root.join("h.args");
        std::fs::write(
            &fixed_args,
            format!(
                "--hybrid-r 0x1000 --hybrid-x 0x1200 --c-imports {} --mem-import c.memory\n",
                c_imports.display()
            ),
        )
        .unwrap();

        let c_part = root.join("c_part.wasm");
        std::fs::write(&c_part, module_with(&[], &["ss_hyb_slice"])).unwrap();

        let sub: Vec<u8> = [&[1u8, 0, 8][..], b"f_401000"].concat();
        let names = sec(0, &[&[4u8][..], b"name", &[1, sub.len() as u8][..], &sub].concat());
        let merged_fixture = [
            &b"\0asm\x01\0\0\0"[..],
            &sec(1, &[1, 0x60, 0, 0]),
            &sec(2, &[&b"\x01\x03env\x0dss_xmod_table\x01"[..], &[0x70, 0, 1]].concat()),
            &sec(3, &[1, 0]),
            &names,
        ]
        .concat();
        let merged_src = root.join("merged-fixture.wasm");
        std::fs::write(&merged_src, &merged_fixture).unwrap();

        let opt_count_file = root.join("opt.count");
        let fake_opt = bin_dir.join("wasm-opt");
        std::fs::write(
            &fake_opt,
            format!(
                "#!/bin/sh\nset -e\nout=\"\"\nin=\"\"\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"-o\" ]; then out=\"$2\"; shift 2; else in=\"$1\"; shift; fi\ndone\ncp \"$in\" \"$out\"\necho x >> {}\n",
                opt_count_file.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake_opt, std::fs::Permissions::from_mode(0o755)).unwrap();

        let fake_merge = bin_dir.join("wasm-merge");
        std::fs::write(
            &fake_merge,
            format!(
                "#!/bin/sh\nset -e\nout=\"\"\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"-o\" ]; then out=\"$2\"; shift 2; else shift; fi\ndone\ncp {} \"$out\"\n",
                merged_src.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake_merge, std::fs::Permissions::from_mode(0o755)).unwrap();

        let opt_args_file = root.join("wasm-opt.args");
        std::fs::write(&opt_args_file, "-O2 -g\n").unwrap();
        let feat_file = root.join("features.txt");
        std::fs::write(&feat_file, "--enable-bulk-memory\n").unwrap();
        let out_wasm = root.join("engine.wasm");

        let cli_args = vec![
            "--modules".into(),
            modules_file.display().to_string(),
            "--dll-dir".into(),
            dll_dir.display().to_string(),
            "--args".into(),
            fixed_args.display().to_string(),
            "--work".into(),
            work.display().to_string(),
            "--c-part".into(),
            c_part.display().to_string(),
            "--out".into(),
            out_wasm.display().to_string(),
            "--wasm-opt".into(),
            fake_opt.display().to_string(),
            "--wasm-opt-args".into(),
            opt_args_file.display().to_string(),
            "--wasm-merge".into(),
            fake_merge.display().to_string(),
            "--features".into(),
            feat_file.display().to_string(),
        ];

        // 1) Cold cache run: compiles module, runs wasm-opt, writes n-m1.tsv, populates both .oz.wasm and .n.tsv in cache.
        hybrid(&cli_args).expect("cold hybrid run");
        let report_path = work.join("dir/n-m1.tsv");
        let report1 = std::fs::read_to_string(&report_path).expect("cold n-m1.tsv");
        let (ok1, total1) = count_report_ok(&report1);
        assert!(
            ok1 > 0 && ok1 == total1,
            "expected non-zero AOT count, got {ok1}/{total1}:\n{report1}"
        );
        assert_eq!(std::fs::read_to_string(&opt_count_file).unwrap().lines().count(), 1);
        let cache_entries: Vec<PathBuf> = std::fs::read_dir(work.join("cache"))
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        let cached_oz = cache_entries
            .iter()
            .find(|p| p.to_string_lossy().ends_with(".oz.wasm"))
            .expect("cached .oz.wasm")
            .clone();
        let cached_tsv = cache_entries
            .iter()
            .find(|p| p.to_string_lossy().ends_with(".n.tsv"))
            .expect("cached .n.tsv")
            .clone();
        assert_eq!(std::fs::read_to_string(&cached_tsv).unwrap(), report1);

        // 2) Warm cache run with empty work/dir (plus a stale n-removed.tsv): must hit cache (opt count stays 1),
        //    restore identical n-m1.tsv, and clean up stale n-removed.tsv.
        std::fs::remove_dir_all(work.join("dir")).unwrap();
        std::fs::create_dir_all(work.join("dir")).unwrap();
        let stale_report = work.join("dir/n-removed.tsv");
        std::fs::write(&stale_report, "stale\n").unwrap();
        hybrid(&cli_args).expect("warm hybrid run");
        assert_eq!(
            std::fs::read_to_string(&opt_count_file).unwrap().lines().count(),
            1,
            "warm cache run must not re-invoke wasm-opt"
        );
        assert!(!stale_report.exists(), "stale n-*.tsv must be removed");
        let report2 = std::fs::read_to_string(&report_path).expect("warm n-m1.tsv");
        assert_eq!(report2, report1);
        let (ok2, total2) = count_report_ok(&report2);
        assert_eq!((ok2, total2), (ok1, total1));

        // 3) Stale pre-fix cache entry (.oz.wasm exists, .n.tsv missing): must fail closed as cache MISS,
        //    recompile cleanly, write n-m1.tsv, and repopulate .n.tsv in cache.
        assert!(cached_oz.is_file());
        std::fs::remove_file(&cached_tsv).unwrap();
        std::fs::remove_dir_all(work.join("dir")).unwrap();
        hybrid(&cli_args).expect("stale-cache recovery run");
        assert_eq!(
            std::fs::read_to_string(&opt_count_file).unwrap().lines().count(),
            2,
            "missing .n.tsv must fail closed as a cache miss"
        );
        let report3 = std::fs::read_to_string(&report_path).expect("recovered n-m1.tsv");
        assert_eq!(report3, report1);
        assert!(cached_tsv.is_file(), ".n.tsv must be repopulated in cache");
        assert_eq!(std::fs::read_to_string(&cached_tsv).unwrap(), report1);

        // 4) Subsequent cold miss in the same workspace (work/dir STILL contains hard-linked n-m1.oz.wasm
        //    and n-m1.tsv): wasm-opt -o must NOT overwrite the previous cache entry's inode in place,
        //    and full build must prune stale .oz.wasm / .n.tsv / .tmp* entries from work/cache while
        //    preserving the active entry and non-cache sentinel files.
        let orig_oz_bytes = std::fs::read(&cached_oz).unwrap();
        let orig_tsv_bytes = std::fs::read(&cached_tsv).unwrap();
        let prev_oz_link = root.join("prev-oz.wasm");
        let prev_tsv_link = root.join("prev-n.tsv");
        std::fs::hard_link(&cached_oz, &prev_oz_link).unwrap();
        std::fs::hard_link(&cached_tsv, &prev_tsv_link).unwrap();
        let stale_oz = work.join("cache/stale-deadbeef.oz.wasm");
        let stale_tsv = work.join("cache/stale-deadbeef.n.tsv");
        let stale_tmp1 = work.join("cache/stale-deadbeef.999.oz.tmp");
        let stale_tmp2 = work.join("cache/stale-deadbeef.tmp0");
        let sentinel = work.join("cache/.keep");
        std::fs::write(&stale_oz, b"stale-oz").unwrap();
        std::fs::write(&stale_tsv, b"stale-tsv").unwrap();
        std::fs::write(&stale_tmp1, b"stale-tmp1").unwrap();
        std::fs::write(&stale_tmp2, b"stale-tmp2").unwrap();
        std::fs::write(&sentinel, b"sentinel").unwrap();
        let oz_path = work.join("dir/n-m1.oz.wasm");
        assert!(oz_path.is_file(), "n-m1.oz.wasm should still be present in work/dir");
        // Different function body: mov eax, 7; add eax, 3; ret
        let pe2 = synthetic_pe(&[0xb8, 0x07, 0x00, 0x00, 0x00, 0x83, 0xc0, 0x03, 0xc3]);
        std::fs::write(dll_dir.join("m1.dll"), &pe2).unwrap();
        hybrid(&cli_args).expect("second cold hybrid run in existing work/dir");
        assert_eq!(
            std::fs::read_to_string(&opt_count_file).unwrap().lines().count(),
            3,
            "modified DLL must miss cache and invoke wasm-opt"
        );
        let new_oz_bytes = std::fs::read(&oz_path).unwrap();
        assert_ne!(
            new_oz_bytes, orig_oz_bytes,
            "modified DLL must produce distinct optimized wasm bytes"
        );
        assert_eq!(
            std::fs::read(&prev_oz_link).unwrap(),
            orig_oz_bytes,
            "previous cached .oz.wasm inode must not be overwritten in place"
        );
        assert_eq!(
            std::fs::read(&prev_tsv_link).unwrap(),
            orig_tsv_bytes,
            "previous cached .n.tsv inode must not be overwritten in place"
        );
        assert!(!cached_oz.exists(), "superseded .oz.wasm must be pruned from cache");
        assert!(!cached_tsv.exists(), "superseded .n.tsv must be pruned from cache");
        assert!(!stale_oz.exists(), "stale .oz.wasm must be pruned from cache");
        assert!(!stale_tsv.exists(), "stale .n.tsv must be pruned from cache");
        assert!(!stale_tmp1.exists(), "stale .oz.tmp must be pruned from cache");
        assert!(!stale_tmp2.exists(), "stale .tmp* must be pruned from cache");
        assert!(sentinel.is_file(), "non-cache sentinel file must be preserved");
        let cache_entries2: Vec<PathBuf> = std::fs::read_dir(work.join("cache"))
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        assert_eq!(
            cache_entries2
                .iter()
                .filter(|p| p.to_string_lossy().ends_with(".oz.wasm"))
                .count(),
            1
        );
        assert_eq!(
            cache_entries2
                .iter()
                .filter(|p| p.to_string_lossy().ends_with(".n.tsv"))
                .count(),
            1
        );

        // Re-running with the current PE hits the preserved active cache entry without re-running wasm-opt.
        let new_tsv_bytes = std::fs::read(&report_path).unwrap();
        std::fs::remove_dir_all(work.join("dir")).unwrap();
        hybrid(&cli_args).expect("warm hit on active cache entry after prune");
        assert_eq!(
            std::fs::read_to_string(&opt_count_file).unwrap().lines().count(),
            3,
            "active cache entry must remain a warm cache hit after prune"
        );
        assert_eq!(std::fs::read(&oz_path).unwrap(), new_oz_bytes);
        assert_eq!(std::fs::read(&report_path).unwrap(), new_tsv_bytes);

        // 5) Partial build (--lists present) must NOT prune existing cache entries.
        let lists_dir = root.join("lists");
        std::fs::create_dir_all(&lists_dir).unwrap();
        std::fs::write(lists_dir.join("lowered-m1.txt"), "0x401000\n").unwrap();
        let mut partial_args = cli_args.clone();
        partial_args.extend(["--lists".into(), lists_dir.display().to_string()]);
        hybrid(&partial_args).expect("partial hybrid run with --lists");
        let cache_after_partial: Vec<PathBuf> = std::fs::read_dir(work.join("cache"))
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        assert_eq!(
            cache_after_partial
                .iter()
                .filter(|p| p.to_string_lossy().ends_with(".oz.wasm"))
                .count(),
            1,
            "partial build with --lists must not prune cache_dir"
        );
        assert_eq!(
            cache_after_partial
                .iter()
                .filter(|p| p.to_string_lossy().ends_with(".n.tsv"))
                .count(),
            1,
            "partial build with --lists must not prune cache_dir"
        );
    }

    /// A C part that exports the link addresses (ss_ctx: its TLS offset; ss_teb and ss_dispatch_hook: their addresses) as immutable i32 globals, and no function.
    fn c_part_with_link_addrs(addrs: [i64; 3]) -> Vec<u8> {
        fn sleb(mut v: i64) -> Vec<u8> {
            let mut out = Vec::new();
            loop {
                let b = (v & 0x7f) as u8;
                v >>= 7;
                if (v == 0 && b & 0x40 == 0) || (v == -1 && b & 0x40 != 0) {
                    out.push(b);
                    return out;
                }
                out.push(b | 0x80);
            }
        }
        let mut glob = vec![addrs.len() as u8];
        for a in addrs {
            glob.extend([0x7f, 0x00, 0x41]);
            glob.extend(sleb(a));
            glob.push(0x0b);
        }
        let mut exp = vec![LINK_ADDR_EXPORTS.len() as u8];
        for (k, n) in LINK_ADDR_EXPORTS.iter().enumerate() {
            exp.extend([&[n.len() as u8][..], n.as_bytes(), &[0x03, k as u8]].concat());
        }
        [
            &b"\0asm\x01\0\0\0"[..],
            &sec(1, &[1, 0x60, 0, 0]),
            &sec(6, &glob),
            &sec(7, &exp),
        ]
        .concat()
    }

    /// The link addresses of the C part are its exports, which the modules import: a C part whose link moved them changes nothing the modules are
    /// built from. So the hyb/cache entries (their names and bytes) of the run with the moved addresses are those of the cold run, the run is a cache hit
    /// (wasm-opt is not invoked again), and the .oz.wasm of the module is the same.
    #[test]
    fn moved_link_addresses_of_the_c_part_keep_the_cache_entries_and_the_modules() {
        use std::os::unix::fs::PermissionsExt;

        struct Cleanup(PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        fn cache_files(dir: &Path) -> BTreeMap<String, Vec<u8>> {
            std::fs::read_dir(dir)
                .unwrap()
                .map(|e| {
                    let p = e.unwrap().path();
                    (
                        p.file_name().unwrap().to_string_lossy().into_owned(),
                        std::fs::read(&p).unwrap(),
                    )
                })
                .collect()
        }

        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../..")
            .join(format!(".tmp-ss-wasmgen-hyb-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let _cleanup = Cleanup(root.clone());
        let dll_dir = root.join("dll");
        let work = root.join("work");
        let bin_dir = root.join("bin");
        std::fs::create_dir_all(&dll_dir).unwrap();
        std::fs::create_dir_all(&work).unwrap();
        std::fs::create_dir_all(&bin_dir).unwrap();

        // Simple x86-64 function: mov eax, 42; ret
        std::fs::write(
            dll_dir.join("m1.dll"),
            synthetic_pe(&[0xb8, 0x2a, 0x00, 0x00, 0x00, 0xc3]),
        )
        .unwrap();
        let modules_file = root.join("modules.tsv");
        std::fs::write(&modules_file, "m1\tm1.dll\t--pdata\n").unwrap();
        let c_imports = root.join("c-imports.txt");
        std::fs::write(&c_imports, "").unwrap();
        let fixed_args = root.join("h.args");
        std::fs::write(
            &fixed_args,
            format!(
                "--hybrid-r 0x1000 --hybrid-x 0x1200 --c-imports {} --mem-import c.memory\n",
                c_imports.display()
            ),
        )
        .unwrap();
        let c_part = root.join("c_part.wasm");
        std::fs::write(&c_part, c_part_with_link_addrs([0x40, 0x1000, 0x3318])).unwrap();

        let sub: Vec<u8> = [&[1u8, 0, 8][..], b"f_401000"].concat();
        let names = sec(0, &[&[4u8][..], b"name", &[1, sub.len() as u8][..], &sub].concat());
        let merged_fixture = [
            &b"\0asm\x01\0\0\0"[..],
            &sec(1, &[1, 0x60, 0, 0]),
            &sec(2, &[&b"\x01\x03env\x0dss_xmod_table\x01"[..], &[0x70, 0, 1]].concat()),
            &sec(3, &[1, 0]),
            &names,
        ]
        .concat();
        let merged_src = root.join("merged-fixture.wasm");
        std::fs::write(&merged_src, &merged_fixture).unwrap();

        let opt_count_file = root.join("opt.count");
        let fake_opt = bin_dir.join("wasm-opt");
        std::fs::write(
            &fake_opt,
            format!(
                "#!/bin/sh\nset -e\nout=\"\"\nin=\"\"\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"-o\" ]; then out=\"$2\"; shift 2; else in=\"$1\"; shift; fi\ndone\ncp \"$in\" \"$out\"\necho x >> {}\n",
                opt_count_file.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake_opt, std::fs::Permissions::from_mode(0o755)).unwrap();
        let fake_merge = bin_dir.join("wasm-merge");
        std::fs::write(
            &fake_merge,
            format!(
                "#!/bin/sh\nset -e\nout=\"\"\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"-o\" ]; then out=\"$2\"; shift 2; else shift; fi\ndone\ncp {} \"$out\"\n",
                merged_src.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake_merge, std::fs::Permissions::from_mode(0o755)).unwrap();
        let opt_args_file = root.join("wasm-opt.args");
        std::fs::write(&opt_args_file, "-O2 -g\n").unwrap();
        let feat_file = root.join("features.txt");
        std::fs::write(&feat_file, "--enable-bulk-memory\n").unwrap();
        let out_wasm = root.join("engine.wasm");

        let cli_args = vec![
            "--modules".into(),
            modules_file.display().to_string(),
            "--dll-dir".into(),
            dll_dir.display().to_string(),
            "--args".into(),
            fixed_args.display().to_string(),
            "--work".into(),
            work.display().to_string(),
            "--c-part".into(),
            c_part.display().to_string(),
            "--out".into(),
            out_wasm.display().to_string(),
            "--wasm-opt".into(),
            fake_opt.display().to_string(),
            "--wasm-opt-args".into(),
            opt_args_file.display().to_string(),
            "--wasm-merge".into(),
            fake_merge.display().to_string(),
            "--features".into(),
            feat_file.display().to_string(),
        ];

        hybrid(&cli_args).expect("cold hybrid run");
        let cold_cache = cache_files(&work.join("cache"));
        let cold_oz = std::fs::read(work.join("dir/n-m1.oz.wasm")).unwrap();

        // another link map: the C part moves ss_ctx (its TLS offset), ss_teb and ss_dispatch_hook
        std::fs::write(&c_part, c_part_with_link_addrs([0x80, 0x5000, 0x9a10])).unwrap();
        std::fs::remove_dir_all(work.join("dir")).unwrap();
        hybrid(&cli_args).expect("hybrid run with the moved link addresses");
        assert_eq!(
            std::fs::read_to_string(&opt_count_file).unwrap().lines().count(),
            1,
            "moved link addresses must not invalidate the cache: wasm-opt must not run again"
        );
        assert_eq!(
            cache_files(&work.join("cache")),
            cold_cache,
            "the cache entries (names and bytes) must not depend on the link addresses"
        );
        assert_eq!(std::fs::read(work.join("dir/n-m1.oz.wasm")).unwrap(), cold_oz);

        // without the cache the module is lifted again under the moved link addresses: its bytes are those of the cold run
        std::fs::remove_dir_all(work.join("cache")).unwrap();
        std::fs::remove_dir_all(work.join("dir")).unwrap();
        hybrid(&cli_args).expect("fresh hybrid run with the moved link addresses");
        assert_eq!(
            std::fs::read_to_string(&opt_count_file).unwrap().lines().count(),
            2,
            "without the cache the module must be lifted and optimized again"
        );
        assert_eq!(
            cache_files(&work.join("cache")),
            cold_cache,
            "the lifted module under the moved link addresses must be byte-identical to the cold run"
        );
        assert_eq!(std::fs::read(work.join("dir/n-m1.oz.wasm")).unwrap(), cold_oz);
    }

    #[cfg(unix)]
    #[test]
    fn exe_sig_uses_sha256_of_bytes_and_is_stable_across_mtime_changes() {
        let mut h_empty = Sha256::new();
        h_empty.update(b"");
        assert_eq!(
            h_empty.finish_hex(),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        let mut h_abc = Sha256::new();
        h_abc.update(b"abc");
        assert_eq!(
            h_abc.finish_hex(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let mut h_multi = Sha256::new();
        h_multi.update(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq");
        assert_eq!(
            h_multi.finish_hex(),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );

        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../..")
            .join(format!(".tmp-ss-wasmgen-exe-sig-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let file = root.join("fake-exe");
        std::fs::write(&file, b"ss-wasmgen-binary-v1").unwrap();
        let sig1 = exe_sig_for_path(&file).unwrap();
        assert_eq!(sig1.len(), 64);

        let st1 = Command::new("touch")
            .args(["-d", "@1700000000", &file.display().to_string()])
            .status()
            .unwrap();
        assert!(st1.success());
        let sig_mtime1 = exe_sig_for_path(&file).unwrap();
        let st2 = Command::new("touch")
            .args(["-d", "@1765000999", &file.display().to_string()])
            .status()
            .unwrap();
        assert!(st2.success());
        let sig_mtime2 = exe_sig_for_path(&file).unwrap();
        assert_eq!(sig1, sig_mtime1, "exe_sig must be immune to mtime changes");
        assert_eq!(sig_mtime1, sig_mtime2, "exe_sig must be immune to mtime changes");

        std::fs::write(&file, b"ss-wasmgen-binary-v2").unwrap();
        let sig_changed = exe_sig_for_path(&file).unwrap();
        assert_ne!(sig1, sig_changed, "exe_sig must change when executable bytes change");
        let _ = std::fs::remove_dir_all(&root);
    }
}
