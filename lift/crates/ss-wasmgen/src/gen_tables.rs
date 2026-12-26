//! `ss-wasmgen gen-tables`: replaces `fe-lift gen-all` and `ss-wasmgen hybrid-n0` in Zero-Clift mode.
//! Rebases all modules in parallel, generates minimal `common.c` (~40 KB: `ss_resp_table`, swap/extra
//! rows, `ss_hook_register` constructors for all hooked DLLs, and O(1) range-routed `ss_direct_call`
//! + `ss_direct_seh_body` + `ss_xmod_dispatch`), generates `realmod.c`, and emits static `exports.rsp`.

use ss_pe::Pe;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::process::ExitCode;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

const USAGE: &str = "usage: ss-wasmgen gen-tables --modules TSV --ss-args FILE --core-hyb TSV --host DIR --out DIR --extra-rows FILE --c-imports FILE --out-rsp FILE";

struct ModRow {
    name: String,
    src: String,
    base: u64,
    base_text: String,
    args: Vec<String>,
    suffix: String,
}

pub fn main(argv: &[String]) -> ExitCode {
    match run(argv) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("error: gen-tables: {e}");
            ExitCode::FAILURE
        }
    }
}

fn stem(src: &str) -> String {
    let name = src.rsplit('/').next().unwrap_or(src);
    name.strip_suffix(".dll").unwrap_or(name).to_string()
}

/// The names that the imports of the link give a module: the folder and the file name of each guest path of its row (`shared/ffmpeg/x64` and
/// `avcodec-58.dll`, as the installer has the file). A row without one (a fixed module) gives the file name of its source.
fn link_names(suffix: &str, src: &str) -> Vec<(String, String)> {
    let names: Vec<(String, String)> = suffix
        .split('|')
        .filter_map(|guest| {
            let (folder, name) = guest.rsplit_once('/').unwrap_or(("", guest));
            (!name.is_empty()).then(|| (folder.to_string(), name.to_string()))
        })
        .collect();
    if names.is_empty() {
        vec![(String::new(), ss_wasmgen::link_exports::file_name(src).to_string())]
    } else {
        names
    }
}

fn read_modules(path: &str) -> Result<Vec<ModRow>, String> {
    let text = fs::read_to_string(path).map_err(|e| format!("{path}: {e}"))?;
    let mut mods = Vec::new();
    for (no, line) in text.lines().enumerate() {
        if line.is_empty() {
            continue;
        }
        let f: Vec<&str> = line.split('\t').collect();
        if f.len() != 5 {
            return Err(format!("{path}:{}: want 5 TAB-separated fields", no + 1));
        }
        let base = u64::from_str_radix(f[2].trim_start_matches("0x"), 16)
            .map_err(|_| format!("{path}:{}: bad base {}", no + 1, f[2]))?;
        mods.push(ModRow {
            name: f[0].to_string(),
            src: f[1].to_string(),
            base,
            base_text: f[2].to_string(),
            args: f[3].split_whitespace().map(String::from).collect(),
            suffix: f[4].to_string(),
        });
    }
    Ok(mods)
}

/// Reads `lift/harness/hyb/hyb-args.tsv`: returns `(module_name, rebased_pe_filename)` for the core modules merged into `engine.wasm`.
fn read_core_hyb(path: &str) -> Result<Vec<(String, String)>, String> {
    let text = fs::read_to_string(path).map_err(|e| format!("{path}: {e}"))?;
    let mut out = Vec::new();
    for line in text.lines() {
        if line.trim().is_empty() || line.starts_with('#') {
            continue;
        }
        let f: Vec<&str> = line.split('\t').collect();
        if f.len() >= 2 {
            out.push((f[0].to_string(), f[1].to_string()));
        }
    }
    Ok(out)
}

fn flag_values(args: &[String], flag: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i + 1 < args.len() {
        if args[i] == flag {
            out.push(args[i + 1].clone());
            i += 2;
        } else {
            i += 1;
        }
    }
    out
}

struct ModMeta {
    pe_filename: String,
    /// The folder and the file name of each guest path of the module (`shared/ffmpeg/x64`, `avutil-56.dll`): the names that the imports of the link give it.
    links: Vec<(String, String)>,
    base: u64,
    size_of_image: u64,
    exports: Vec<ss_pe::Export>,
    hooks: Vec<ss_wasmgen::hooks::HookPoint>,
    swaps: Vec<(u64, String)>,
    hles: Vec<(u64, String)>,
    iat_rows: Vec<(u64, String)>,
    /// Data imports (imports_table::DATA_ROWS): the IAT slot and the runtime object that it holds (ss_data_slots).
    data_slots: Vec<(u64, String)>,
    /// Static imports with no IAT row: neither the name nor the ordinal (`#<n>`) has a row in the table.
    skipped_imports: usize,
    /// The IAT slot VA, the DLL and the API (`#<n>` for an ordinal) of each import of `skipped_imports`.
    unanswered: Vec<(u64, String, String)>,
    /// Delay-loaded imports; gen-tables emits no IAT row for them.
    delay_imports: usize,
    /// The image has except landings (ss_decode::seh): its SEH bodies are dispatched through `direct_seh_body_<name>` (hybrid.rs).
    seh_landings: bool,
}

fn inspect_pe(pe_filename: String, bytes: &[u8], args: &[String]) -> Result<ModMeta, String> {
    let pe = Pe::parse(bytes).map_err(|e| format!("{pe_filename}: {e}"))?;
    let base = pe.optional.image_base;
    let size_of_image = pe.optional.size_of_image as u64;
    let mut hooks = Vec::new();
    let hook_files = flag_values(args, "--hook-points");
    for p in &hook_files {
        let t = fs::read_to_string(p).map_err(|e| format!("{p}: {e}"))?;
        hooks.extend(ss_wasmgen::hooks::parse_hook_points(&t, &pe).map_err(|e| format!("{pe_filename} ({p}): {e}"))?);
    }
    if !hook_files.is_empty() {
        let explicit: Vec<u64> = hooks.iter().map(|h: &ss_wasmgen::hooks::HookPoint| h.va).collect();
        // The table names the candidates that the engine build guards (`SHIPPING`, the mode of hybrid.cmd): the same set as its compile gets.
        hooks.extend(
            ss_wasmgen::hooks::generic_hook_candidates(&pe, &explicit, ss_wasmgen::hooks::SHIPPING)
                .map_err(|e| format!("{pe_filename} (hook candidates): {e}"))?,
        );
    }
    let mut swaps = Vec::new();
    for p in flag_values(args, "--swap-entries") {
        let t = fs::read_to_string(&p).map_err(|e| format!("{p}: {e}"))?;
        swaps
            .extend(ss_wasmgen::hooks::parse_named_entries(&t, base).map_err(|e| format!("{pe_filename} ({p}): {e}"))?);
    }
    let mut hles = Vec::new();
    for p in flag_values(args, "--hle-entries") {
        let t = fs::read_to_string(&p).map_err(|e| format!("{p}: {e}"))?;
        hles.extend(ss_wasmgen::hooks::parse_named_entries(&t, base).map_err(|e| format!("{pe_filename} ({p}): {e}"))?);
    }
    let mut iat_rows = Vec::new();
    let mut data_slots = Vec::new();
    let mut skipped_imports = 0usize;
    let mut unanswered = Vec::new();
    match pe.imports() {
        Ok(imps) => {
            for imp in imps {
                for ent in imp.entries {
                    let api = match &ent.symbol {
                        ss_pe::ImportSymbol::Name { name, .. } => name.clone(),
                        ss_pe::ImportSymbol::Ordinal(n) => format!("#{n}"),
                    };
                    let import = format!("{}!{api}", imp.dll);
                    match (
                        ss_wasmgen::imports_table::lookup(&import),
                        ss_wasmgen::imports_table::data_row(&import),
                    ) {
                        (Some((fn_name, _)), _) => iat_rows.push((ent.iat_va, fn_name.to_string())),
                        (None, Some(object)) => data_slots.push((ent.iat_va, object.to_string())),
                        (None, None) => {
                            skipped_imports += 1;
                            unanswered.push((ent.iat_va, imp.dll.to_string(), api));
                        }
                    }
                }
            }
        }
        Err(e) => eprintln!("warning: {pe_filename}: static imports not read ({e}); no IAT rows for this image"),
    }
    let exports = match pe.exports() {
        Ok(exports) => exports,
        Err(e) => {
            eprintln!("warning: {pe_filename}: export table not read ({e}); no import binds to this image");
            Vec::new()
        }
    };
    let delay_imports = match pe.delay_imports() {
        Ok(dl) => dl.iter().map(|imp| imp.entries.len()).sum(),
        Err(e) => {
            eprintln!("warning: {pe_filename}: delay-loaded imports not read ({e})");
            0
        }
    };
    let seh = ss_decode::seh::landings(&pe).map_err(|e| format!("{pe_filename}: {e}"))?;
    for h in &seh.skipped_handlers {
        eprintln!("warning: {pe_filename}: handler {h:#x} is neither a Delphi nor an MSVC scope table; its tables give no except landings");
    }
    let seh_landings = !seh.by_func.is_empty();
    Ok(ModMeta {
        pe_filename,
        links: Vec::new(),
        base,
        size_of_image,
        exports,
        hooks,
        swaps,
        hles,
        iat_rows,
        data_slots,
        skipped_imports,
        unanswered,
        delay_imports,
        seh_landings,
    })
}

fn run(argv: &[String]) -> Result<(), String> {
    let (mut modules, mut ss_args, mut core_hyb, mut host, mut out) = (None, None, None, None, None);
    let (mut extra_rows, mut c_imports, mut out_rsp) = (None, None, None);
    let mut i = 0;
    while i < argv.len() {
        let v = argv
            .get(i + 1)
            .ok_or_else(|| format!("{} needs a value\n{USAGE}", argv[i]))?
            .clone();
        match argv[i].as_str() {
            "--modules" => modules = Some(v),
            "--ss-args" => ss_args = Some(v),
            "--core-hyb" => core_hyb = Some(v),
            "--host" => host = Some(v),
            "--out" => out = Some(v),
            "--extra-rows" => extra_rows = Some(v),
            "--c-imports" => c_imports = Some(v),
            "--out-rsp" => out_rsp = Some(v),
            _ => return Err(format!("unknown option {}\n{USAGE}", argv[i])),
        }
        i += 2;
    }
    let need = |o: Option<String>, n: &str| o.ok_or_else(|| format!("{n} is required\n{USAGE}"));
    let modules_path = need(modules, "--modules")?;
    let ss_args_path = need(ss_args, "--ss-args")?;
    let core_hyb_path = need(core_hyb, "--core-hyb")?;
    let host = need(host, "--host")?;
    let out = need(out, "--out")?;
    let extra_rows_path = need(extra_rows, "--extra-rows")?;
    let c_imports_path = need(c_imports, "--c-imports")?;
    let out_rsp_path = need(out_rsp, "--out-rsp")?;

    let mods = read_modules(&modules_path)?;
    let core_list = read_core_hyb(&core_hyb_path)?;
    let ss_argv: Vec<String> = fs::read_to_string(&ss_args_path)
        .map_err(|e| format!("{ss_args_path}: {e}"))?
        .split_whitespace()
        .map(String::from)
        .collect();

    let mut extra_imp: Option<String> = None;
    for p in flag_values(&ss_argv, "--extra-imports")
        .into_iter()
        .chain(mods.iter().flat_map(|m| flag_values(&m.args, "--extra-imports")))
    {
        match &extra_imp {
            Some(old) if *old != p => return Err(format!("--extra-imports mismatch: {old} vs {p}")),
            _ => extra_imp = Some(p),
        }
    }
    if let Some(p) = &extra_imp {
        let text = fs::read_to_string(p).map_err(|e| format!("{p}: {e}"))?;
        let _ = ss_wasmgen::imports_table::set_extra(&text);
    }

    let dll_dir = format!("{out}/dll");
    fs::create_dir_all(&dll_dir).map_err(|e| format!("{dll_dir}: {e}"))?;

    // Rebase all realmods and inspect PE headers/hooks/swaps/HLE in parallel.
    let total = mods.len() + 1;
    let metas: Mutex<Vec<Option<ModMeta>>> = Mutex::new((0..total).map(|_| None).collect());
    let next = AtomicUsize::new(0);
    let failed: Mutex<Option<String>> = Mutex::new(None);
    let workers = std::thread::available_parallelism()
        .map_or(2, |n| n.get())
        .min(16)
        .min(total);
    let ss_path = format!("{host}/binaries/win64/FLEngine_x64.dll");
    std::thread::scope(|s| {
        for _ in 0..workers {
            s.spawn(|| loop {
                let idx = next.fetch_add(1, Ordering::SeqCst);
                if idx >= total {
                    break;
                }
                let res = if idx == 0 {
                    fs::read(&ss_path)
                        .map_err(|e| format!("{ss_path}: {e}"))
                        .and_then(|bytes| inspect_pe("FLEngine_x64.dll".into(), &bytes, &ss_argv))
                } else {
                    let m = &mods[idx - 1];
                    let src = format!("{host}/{}", m.src);
                    let pe_name = format!("{}.{:x}.dll", stem(&m.src), m.base);
                    let dst = format!("{dll_dir}/{pe_name}");
                    fs::read(&src)
                        .map_err(|e| format!("{src}: {e}"))
                        .and_then(|data| ss_pe::rebase::rebase(&data, m.base).map_err(|e| format!("{src}: {e}")))
                        .and_then(|(bytes, _)| {
                            fs::write(&dst, &bytes).map_err(|e| format!("{dst}: {e}"))?;
                            inspect_pe(pe_name, &bytes, &m.args).map(|meta| ModMeta {
                                links: link_names(&m.suffix, &m.src),
                                ..meta
                            })
                        })
                };
                match res {
                    Ok(meta) => metas.lock().unwrap_or_else(|p| p.into_inner())[idx] = Some(meta),
                    Err(e) => {
                        let mut g = failed.lock().unwrap_or_else(|p| p.into_inner());
                        if g.is_none() {
                            *g = Some(e);
                        }
                        next.store(total, Ordering::SeqCst);
                        break;
                    }
                }
            });
        }
    });
    if let Some(e) = failed.into_inner().unwrap_or_else(|p| p.into_inner()) {
        return Err(e);
    }
    let metas: Vec<ModMeta> = metas
        .into_inner()
        .unwrap_or_else(|p| p.into_inner())
        .into_iter()
        .map(|m| m.ok_or_else(|| "missing module metadata".to_string()))
        .collect::<Result<_, _>>()?;

    let skipped: usize = metas.iter().map(|m| m.skipped_imports).sum();
    let delayed: usize = metas.iter().map(|m| m.delay_imports).sum();
    eprintln!(
        "gen-tables: {skipped} static imports without an IAT row (no table row for the name or the ordinal), {delayed} delay-loaded imports without an IAT row; `ss-wasmgen audit-imports` lists them"
    );
    let link: Vec<ss_wasmgen::link_exports::LinkModule> = metas
        .iter()
        .skip(1)
        .enumerate()
        .flat_map(|(index, m)| {
            m.links
                .iter()
                .map(move |(folder, dll)| ss_wasmgen::link_exports::LinkModule {
                    folder: folder.as_str(),
                    dll: dll.as_str(),
                    index,
                    base: m.base,
                    exports: &m.exports,
                })
        })
        .collect();
    let unanswered: Vec<(u64, &str, &str, &str)> = metas
        .iter()
        .flat_map(|m| {
            let from = m.links.first().map_or("", |(folder, _)| folder.as_str());
            m.unanswered
                .iter()
                .map(move |(va, dll, api)| (*va, from, dll.as_str(), api.as_str()))
        })
        .collect();
    let iat_binds = ss_wasmgen::link_exports::bind_rows(&link, &unanswered);
    eprintln!(
        "gen-tables: {} unanswered imports dispatch to an export of a real module of the link; {} name a real module that does not export them (their rows stop by name)",
        iat_binds.bound, iat_binds.stopped
    );

    // Collect dispatch table rows: swap entries + extra rows + response table pseudo-VAs.
    let mut rows: BTreeMap<u64, String> = BTreeMap::new();
    let mut swap_syms: BTreeSet<String> = BTreeSet::new();
    let mut hle_syms: BTreeSet<String> = BTreeSet::new();
    let mut data_slots: BTreeMap<u64, String> = BTreeMap::new();
    for m in &metas {
        for &(va, ref name) in &m.swaps {
            let sym = format!("ss_swap_{name}");
            rows.insert(va, sym.clone());
            swap_syms.insert(sym);
        }
        for (_, name) in &m.hles {
            hle_syms.insert(format!("ss_hle_{name}"));
        }
        for &(va, ref sym) in &m.iat_rows {
            rows.entry(va).or_insert_with(|| sym.clone());
        }
        for &(va, ref object) in &m.data_slots {
            data_slots.entry(va).or_insert_with(|| object.clone());
        }
    }
    for (va, sym) in &iat_binds.rows {
        rows.entry(*va).or_insert_with(|| sym.clone());
    }
    // Parse extra rows (fruity_host_slot0..2)
    let extra_text = fs::read_to_string(&extra_rows_path).map_err(|e| format!("{extra_rows_path}: {e}"))?;
    for (no, l) in extra_text.lines().enumerate() {
        let t = l.split('#').next().unwrap_or("").trim();
        if t.is_empty() {
            continue;
        }
        let parts: Vec<&str> = t.split_whitespace().collect();
        if parts.len() != 2 {
            return Err(format!("{extra_rows_path}:{}: want `<0xVA> <name>`", no + 1));
        }
        let va = u64::from_str_radix(parts[0].trim_start_matches("0x"), 16)
            .map_err(|_| format!("{extra_rows_path}:{}: bad VA", no + 1))?;
        rows.insert(va, parts[1].to_string());
    }
    // Append response table pseudo-VAs from imports_table (by reusing dispatch_and_resp_tables output cleanly)
    let resp_raw = ss_wasmgen::imports_table::dispatch_and_resp_tables(&BTreeSet::new());
    let resp_lines: Vec<&str> = resp_raw.lines().collect();
    let mut intab = false;
    for l in &resp_lines {
        if l.starts_with("const ss_fn_entry ss_dispatch_table[]") {
            intab = true;
            continue;
        }
        if intab {
            if l.starts_with("};") {
                intab = false;
                continue;
            }
            if let Some(rest) = l.strip_prefix("    { UINT64_C(0x") {
                if let Some((hex, tail)) = rest.split_once("), ") {
                    if let Some(name) = tail.strip_suffix(" },") {
                        let va = u64::from_str_radix(hex, 16).map_err(|e| format!("resp va: {e}"))?;
                        rows.insert(va, name.to_string());
                    }
                }
            }
        }
    }
    let resp_start = resp_lines
        .iter()
        .position(|l| l.starts_with("const ss_resp_entry ss_resp_table[] = {"))
        .ok_or("no ss_resp_table")?;
    let resp_end = (resp_start..resp_lines.len())
        .find(|&k| resp_lines[k].starts_with("const uint64_t ss_resp_count"))
        .ok_or("no ss_resp_count")?;
    let resp_block = resp_lines[resp_start..=resp_end].join("\n");

    // Map core module PE filenames -> (hyb_name, base, end)
    let meta_by_pe: BTreeMap<&str, &ModMeta> = metas.iter().map(|m| (m.pe_filename.as_str(), m)).collect();
    let core_pe_set: BTreeSet<&str> = core_list.iter().map(|(_, p)| p.as_str()).collect();
    let xmod_min: Option<u64> = metas
        .iter()
        .filter(|m| !core_pe_set.contains(m.pe_filename.as_str()))
        .map(|m| m.base)
        .min();
    let mut core_ranges: Vec<(String, u64, u64)> = Vec::new();
    let mut seh_ranges: Vec<(String, u64, u64)> = Vec::new();
    for (hyb_name, pe_file) in &core_list {
        let m = meta_by_pe
            .get(pe_file.as_str())
            .ok_or_else(|| format!("core module {hyb_name} ({pe_file}) not found in modules.tsv"))?;
        core_ranges.push((hyb_name.clone(), m.base, m.base + m.size_of_image));
        if m.seh_landings {
            seh_ranges.push((hyb_name.clone(), m.base, m.base + m.size_of_image));
        }
    }

    // Emit minimal common.c (~40 KB)
    let mut s = String::with_capacity(64 * 1024);
    s += "/* Zero-Clift dispatch & metadata tables (generated by ss-wasmgen gen-tables) */\n";
    s += "#include \"ss_runtime.h\"\n#include \"ss_sse.h\"\n#include \"ss_dispatch.h\"\n#include \"ss_modules.h\"\n#include \"ss_vmap.h\"\n#include \"ss_realmod.h\"\n\n";
    let mut protos: BTreeSet<&str> = BTreeSet::new();
    for name in rows.values() {
        protos.insert(name.as_str());
    }
    for name in protos {
        s += &format!("void {name}(void);\n");
    }
    s += "\nconst ss_fn_entry ss_dispatch_table[] = {\n";
    for (va, name) in &rows {
        s += &format!("    {{ UINT64_C(0x{va:x}), {name} }},\n");
    }
    s += &format!("}};\nconst uint64_t ss_dispatch_count = {};\n\n", rows.len());
    s += &resp_block;
    s += "\n\n";
    s += &data_slot_table(&data_slots);
    s += "\n";
    s += &iat_binds.defs;
    s += "\n";

    // Inline hook point registrations for ALL hooked modules (core + plugins)
    for m in &metas {
        if m.hooks.is_empty() {
            continue;
        }
        s += &format!("static const ss_hook_point ss_hook_points_{:x}[] = {{\n", m.base);
        for p in &m.hooks {
            s += &format!(
                "    {{ UINT64_C({:#x}), UINT64_C({:#x}), {:#x} }},\n",
                p.va, p.orig5, p.prot
            );
        }
        s += "};\n";
        s += &format!(
            "static void __attribute__((constructor)) ss_hook_init_{b:x}(void) {{ ss_hook_register(UINT64_C({b:#x}), UINT64_C({sz:#x}), ss_hook_points_{b:x}, {n}u); }}\n",
            b = m.base,
            sz = m.size_of_image,
            n = m.hooks.len()
        );
    }
    s += "\n";

    // Pure-WASM O(1) range-routed core module dispatcher + SEH body dispatcher + separate plugin dispatcher.
    // Explicit import_module("d<name>") lets hybrid.rs merge all direct modules + C part in ONE single wasm-merge pass.
    for (hyb_name, _, _) in &core_ranges {
        s += &format!(
            "__attribute__((import_module(\"d{hyb_name}\"), import_name(\"direct_call_{hyb_name}\")))\nextern int direct_call_{hyb_name}(uint32_t va, int count_progress);\n"
        );
    }
    s += "int ss_direct_call(uint32_t va, int count_progress) {\n";
    for (hyb_name, lo, hi) in &core_ranges {
        s += &format!("    if (va >= UINT32_C({lo:#x}) && va < UINT32_C({hi:#x})) return direct_call_{hyb_name}(va, count_progress);\n");
    }
    s += "    return 0;\n}\n\n";
    for (hyb_name, _, _) in &seh_ranges {
        s += &format!(
            "__attribute__((import_module(\"d{hyb_name}\"), import_name(\"direct_seh_body_{hyb_name}\")))\nextern int direct_seh_body_{hyb_name}(uint32_t va);\n"
        );
    }
    s += "int ss_direct_seh_body(uint32_t va) {\n";
    for (hyb_name, lo, hi) in &seh_ranges {
        s += &format!(
            "    if (va >= UINT32_C({lo:#x}) && va < UINT32_C({hi:#x})) return direct_seh_body_{hyb_name}(va);\n"
        );
    }
    s += "    return 0;\n}\n\n";
    s += "__attribute__((import_module(\"xmod\"), import_name(\"ss_xmod_route\")))\nextern int ss_xmod_route(uint32_t va, int count_progress);\n";
    if let Some(lo) = xmod_min {
        s += &format!("int ss_xmod_dispatch(uint32_t va, int count_progress) {{ if (va < UINT32_C({lo:#x})) return 0; return ss_xmod_route(va, count_progress); }}\n");
    } else {
        s += "int ss_xmod_dispatch(uint32_t va, int count_progress) { return ss_xmod_route(va, count_progress); }\n";
    }

    fs::write(format!("{out}/common.c"), &s).map_err(|e| format!("{out}/common.c: {e}"))?;
    fs::write(format!("{out}/realmod.c"), realmod(&mods)).map_err(|e| format!("{out}/realmod.c: {e}"))?;

    // Emit static exports.rsp (ZERO f_<va> exports!)
    let mut exported: BTreeSet<String> = BTreeSet::new();
    let ci_text = fs::read_to_string(&c_imports_path).map_err(|e| format!("{c_imports_path}: {e}"))?;
    for l in ci_text.lines().map(str::trim).filter(|l| !l.is_empty()) {
        let sym = match l.split_once('=') {
            Some((_, b)) => b.to_string(),
            None => format!("ss_imp_{l}"),
        };
        exported.insert(sym);
    }
    for name in ss_wasmgen::lower::x87::helper_names() {
        exported.insert(name.to_string());
    }
    for fixed in [
        "ss_hyb_dispatch",
        "ss_hyb_slice",
        "ss_hyb_loop_slice",
        "ss_hyb_spin_slice",
        "ss_hyb_gs_ld8",
        "ss_hyb_mx",
        "ss_mxcsr_load",
        "ss_mxcsr_store",
        "ss_x87_load_cw",
        "ss_x87_store_cw",
        "ss_hyb_cas",
        "ss_hyb_xchg",
        "ss_hyb_xadd",
        "ss_hyb_cmpxchg16b",
        "ss_interp_call",
        "ss_seh_run",
        "ss_landing_run",
        "ss_prune_stop",
        "ss_trap_stop",
        "ss_hook_target",
        "ss_site_store32",
        "ss_cpuid",
    ] {
        exported.insert(fixed.to_string());
    }
    exported.extend(swap_syms);
    exported.extend(hle_syms);
    exported.extend(crate::hybrid::LINK_ADDR_EXPORTS.map(str::to_string));
    let rsp_text: String = exported
        .iter()
        .map(|n| format!("-Wl,--export-if-defined={n}\n-Wl,--export-if-defined=__wrap_{n}\n"))
        .collect();
    fs::write(&out_rsp_path, rsp_text).map_err(|e| format!("{out_rsp_path}: {e}"))?;

    let hook_mods = metas.iter().filter(|m| !m.hooks.is_empty()).count();
    println!(
        "gen-tables: {} modules rebased, {} common.c rows ({} bytes), {} hooked DLLs, {} core dispatchers, {} exports.rsp symbols",
        mods.len(),
        rows.len(),
        s.len(),
        hook_mods,
        core_ranges.len(),
        exported.len()
    );
    Ok(())
}

/// `ss_data_slots` and `ss_data_slot_count` (ss_modules.h): the IAT slot of each data import and the runtime object it holds. The objects are declared here and
/// defined by the runtime. An empty table is one zero entry with count 0 (a C array needs at least one element).
fn data_slot_table(slots: &BTreeMap<u64, String>) -> String {
    let mut s = String::new();
    let objects: BTreeSet<&str> = slots.values().map(String::as_str).collect();
    for object in objects {
        s += &format!("extern uint8_t {object}[];\n");
    }
    s += "const ss_data_slot ss_data_slots[] = {\n";
    if slots.is_empty() {
        s += "    { 0, 0 },\n";
    }
    for (va, object) in slots {
        s += &format!("    {{ UINT64_C({va:#x}), (const void *)({object}) }},\n");
    }
    s += &format!("}};\nconst uint64_t ss_data_slot_count = {};\n", slots.len());
    s
}

fn realmod(mods: &[ModRow]) -> String {
    let mut s = String::from("/* generated by ss-wasmgen gen-tables */\n");
    s += "#include \"ss_realmod.h\"\n";
    s += "const ss_realmod_entry ss_realmod_table[] = {\n";
    for m in mods {
        s += &format!("    {{ \"{}\", UINT64_C({}) }},\n", m.name, m.base_text);
    }
    s += "};\n";
    s += &format!("const uint64_t ss_realmod_count = {};\n", mods.len());
    let paths = path_entries(mods);
    if !paths.is_empty() {
        s += "const ss_realmod_path_entry ss_realmod_path_table[] = {\n";
        for (suffix, name) in &paths {
            s += &format!("    {{ \"{}\", \"{}\" }},\n", suffix.replace('/', "\\\\"), name);
        }
        s += "};\n";
        s += &format!("const uint64_t ss_realmod_path_count = {};\n", paths.len());
    }
    s
}

/// The path table's entries (suffix, realmod name): each suffix of a module row names its realmod. A row's suffixes are `|`-separated (Issue #2243:
/// the DLLs of one image, e.g. Wasp and Wasp XT, share one realmod).
fn path_entries(mods: &[ModRow]) -> Vec<(String, &str)> {
    mods.iter()
        .flat_map(|m| {
            m.suffix
                .split('|')
                .filter(|s| !s.is_empty())
                .map(move |s| (s.to_string(), m.name.as_str()))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(name: &str, suffix: &str) -> ModRow {
        ModRow {
            name: name.into(),
            src: String::new(),
            base: 0,
            base_text: String::new(),
            args: Vec::new(),
            suffix: suffix.into(),
        }
    }

    #[test]
    fn a_data_slot_holds_the_address_of_its_runtime_object() {
        let mut slots = BTreeMap::new();
        slots.insert(0x1809424c8u64, "ss_msvcp_cout_obj".to_string());
        let text = data_slot_table(&slots);
        assert!(text.contains("extern uint8_t ss_msvcp_cout_obj[];\n"), "{text}");
        assert!(
            text.contains("    { UINT64_C(0x1809424c8), (const void *)(ss_msvcp_cout_obj) },\n"),
            "{text}"
        );
        assert!(text.ends_with("const uint64_t ss_data_slot_count = 1;\n"), "{text}");
        let empty = data_slot_table(&BTreeMap::new());
        assert!(empty.contains("    { 0, 0 },\n"), "{empty}");
        assert!(empty.ends_with("const uint64_t ss_data_slot_count = 0;\n"), "{empty}");
    }

    #[test]
    fn a_module_is_named_by_the_file_name_of_its_guest_path_not_by_its_key() {
        assert_eq!(
            link_names(
                "shared/ffmpeg/x64/avcodec-58.dll",
                "lift/out-plugins/ffmpeg.avcodec-58.dll"
            ),
            [("shared/ffmpeg/x64".to_string(), "avcodec-58.dll".to_string())]
        );
        assert_eq!(
            link_names(
                "plugins/fruity/generators/wasp xt/wasp xt_x64.dll|plugins/fruity/generators/wasp/wasp_x64.dll",
                "lift/out-plugins/generators.wasp-xt.wasp_xt_x64.dll"
            ),
            [
                (
                    "plugins/fruity/generators/wasp xt".to_string(),
                    "wasp xt_x64.dll".to_string()
                ),
                ("plugins/fruity/generators/wasp".to_string(), "wasp_x64.dll".to_string()),
            ]
        );
    }

    #[test]
    fn a_fixed_module_without_a_guest_path_is_named_by_its_source() {
        assert_eq!(
            link_names("plugins/fruity/", "lift/out-plugins/fruity_delay2_x64.dll"),
            [(String::new(), "fruity_delay2_x64.dll".to_string())]
        );
        assert_eq!(
            link_names("", "lift/out-ext/dsp_ippv2_x64.dll"),
            [(String::new(), "dsp_ippv2_x64.dll".to_string())]
        );
    }

    #[test]
    fn the_suffixes_of_one_row_name_one_realmod() {
        let mods = [
            row(
                "generators.wasp-xt.wasp_xt_x64.dll",
                "plugins/fruity/generators/wasp xt/wasp xt_x64.dll|plugins/fruity/generators/wasp/wasp_x64.dll",
            ),
            row("effects.x.x_x64.dll", ""),
        ];
        assert_eq!(
            path_entries(&mods),
            [
                (
                    "plugins/fruity/generators/wasp xt/wasp xt_x64.dll".to_string(),
                    "generators.wasp-xt.wasp_xt_x64.dll"
                ),
                (
                    "plugins/fruity/generators/wasp/wasp_x64.dll".to_string(),
                    "generators.wasp-xt.wasp_xt_x64.dll"
                ),
            ]
        );
    }
}
