//! `ss-wasmgen audit-imports`: lists every import of the given PE images and whether the wiring table answers it
//! (the logic is in `ss_wasmgen::audit`). The TSV goes to stdout, or to `--out`; the summary goes to stderr.

use ss_wasmgen::audit;
use ss_wasmgen::imports_table::rows_with_extra;
use std::fs;
use std::process::ExitCode;

const USAGE: &str = "usage: ss-wasmgen audit-imports [--extra-imports FILE] [--max-unresolved N] [--out FILE] PE...";

pub fn main(argv: &[String]) -> ExitCode {
    match run(argv) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("error: audit-imports: {e}");
            ExitCode::FAILURE
        }
    }
}

fn next_value<'a>(it: &mut impl Iterator<Item = &'a String>, flag: &str) -> Result<String, String> {
    it.next()
        .cloned()
        .ok_or_else(|| format!("{flag} needs a value\n{USAGE}"))
}

fn run(argv: &[String]) -> Result<(), String> {
    let (mut extra, mut max, mut out) = (None, None, None);
    let mut pes: Vec<String> = Vec::new();
    let mut it = argv.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--extra-imports" => extra = Some(next_value(&mut it, a)?),
            "--max-unresolved" => {
                let v = next_value(&mut it, a)?;
                let n = v
                    .parse::<usize>()
                    .map_err(|_| format!("--max-unresolved: not a count: {v}\n{USAGE}"))?;
                max = Some(n);
            }
            "--out" => out = Some(next_value(&mut it, a)?),
            s if s.starts_with("--") => return Err(format!("unknown option {s}\n{USAGE}")),
            _ => pes.push(a.clone()),
        }
    }
    if pes.is_empty() {
        return Err(format!("no PE image given\n{USAGE}"));
    }

    let extra_text = match &extra {
        Some(p) => fs::read_to_string(p).map_err(|e| format!("{p}: {e}"))?,
        None => String::new(),
    };
    let rows = rows_with_extra(&extra_text).map_err(|e| format!("{}: {e}", extra.as_deref().unwrap_or("")))?;

    let mut images: Vec<(&str, Vec<u8>)> = Vec::new();
    for p in &pes {
        images.push((p.as_str(), fs::read(p).map_err(|e| format!("{p}: {e}"))?));
    }
    let refs: Vec<(&str, &[u8])> = images.iter().map(|(n, b)| (*n, b.as_slice())).collect();
    let report = audit::audit(&refs, &rows)?;

    let tsv = report.to_tsv();
    match &out {
        Some(p) => fs::write(p, &tsv).map_err(|e| format!("{p}: {e}"))?,
        None => print!("{tsv}"),
    }
    let (total, resolved) = report.count(None);
    eprintln!(
        "audit-imports: {} PE images, {total} distinct imports, {resolved} resolved, {} unresolved",
        pes.len(),
        total - resolved
    );
    if let Some(m) = max {
        audit::check_max_unresolved(&report, m)?;
    }
    Ok(())
}
