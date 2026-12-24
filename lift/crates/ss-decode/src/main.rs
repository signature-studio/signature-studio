use ss_decode::coderefs::{self, Class};
use ss_decode::{analyze, analyze_with_pdata, analyze_with_pdata_adjustors, analyze_with_seeds, relocseeds, Text};
use ss_pe::Pe;
use std::process::ExitCode;

fn usage() -> ExitCode {
    eprintln!("usage: ss-decode closure FILE [--mnemonics] [--pdata [--adjustors]] [--reloc-seeds] | ss-decode reloc-seeds FILE [--not-function] | ss-decode vcall-thunks FILE | ss-decode jmp-reg FILE | ss-decode setjmp-entries FILE | ss-decode code-refs FILE");
    ExitCode::from(64)
}

/// `code-refs FILE`: the `lea` targets in `.text` that are not a `.pdata` function start (`ss_decode::coderefs`), one per line on stdout
/// (`target_rva target_va site_va class byte_before`, by target; `byte_before` is `-` when it is not in code). The counts per class go to stderr.
fn code_refs(path: &str) -> Result<(), String> {
    let data = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    let pe = Pe::parse(&data).map_err(|e| format!("{path}: {e}"))?;
    let refs = coderefs::analyze(&pe)?;
    eprintln!("code_refs          {}", refs.len());
    for k in [Class::Start, Class::Interior, Class::Other] {
        eprintln!(
            "code_refs_{:<9}{}",
            k.name(),
            refs.iter().filter(|r| r.class == k).count()
        );
    }
    println!("target_rva\ttarget_va\tsite_va\tclass\tbyte_before");
    for r in &refs {
        let rva = pe
            .va_to_rva(r.target_va)
            .map_err(|e| format!("{:#x}: {e}", r.target_va))?;
        let before = r.byte_before.map_or_else(|| "-".to_string(), |b| format!("{b:02X}"));
        println!(
            "{rva:#x}\t{:#x}\t{:#x}\t{}\t{before}",
            r.target_va,
            r.site_va,
            r.class.name()
        );
    }
    Ok(())
}

/// `jmp-reg FILE`: every `jmp reg` the `.pdata` closure reaches, one line each (`ss_decode::survey`), then the summary.
fn jmp_reg(path: &str) -> Result<(), String> {
    let data = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    let pe = Pe::parse(&data).map_err(|e| format!("{path}: {e}"))?;
    let a = analyze_with_pdata(&pe)?;
    let (lines, s) = ss_decode::survey::report(&pe, &a)?;
    for l in &lines {
        println!("{l}");
    }
    println!("summary sites {}", s.sites);
    println!("summary resolved_tables {}", s.resolved_tables);
    println!("summary unrecognized_table_shape {}", s.unrecognized_table_shape);
    println!("summary unrecognized_other {}", s.unrecognized_other);
    println!("summary misrecognized {}", s.misrecognized);
    Ok(())
}

fn run(path: &str, mnemonics: bool, pdata: bool, adjustors: bool, reloc: bool) -> Result<(), String> {
    let data = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    let pe = Pe::parse(&data).map_err(|e| format!("{path}: {e}"))?;
    let text = Text::from_pe(&pe)?;
    let rs = if reloc {
        Some(relocseeds::reloc_seeds(&pe)?)
    } else {
        None
    };
    let a = match (&rs, pdata, adjustors) {
        (None, true, true) => analyze_with_pdata_adjustors(&pe)?,
        (None, true, false) => analyze_with_pdata(&pe)?,
        (None, false, _) => analyze(&pe)?,
        (Some(r), _, _) => {
            let mut extra = Vec::new();
            if pdata {
                extra.extend(ss_decode::pdata_seeds(&pe)?);
                if adjustors {
                    extra.extend(ss_decode::adjustor::adjustor_seeds(&pe)?);
                }
            }
            extra.extend(r.seeds.iter().copied());
            analyze_with_seeds(&pe, &extra)?
        }
    };
    let c = &a.closure;
    let first = &text.ranges()[0];
    println!("text_va            {:#x}", first.va);
    println!("text_size          {:#x}", first.bytes.len());
    println!("text_ranges        {}", text.ranges().len());
    for r in text.ranges() {
        println!("  range            {:#x} size {:#x}", r.va, r.bytes.len());
    }
    if let Some(r) = &rs {
        println!("reloc_slots        {}", r.slots);
        println!("reloc_unreadable   {}", r.unreadable_slots);
        println!("reloc_in_code      {}", r.in_code);
        println!("reloc_seeds        {}", r.seeds.len());
        println!("reloc_not_function {}", r.not_function.len());
    }
    println!(
        "entry_va           {:#x}",
        pe.rva_to_va(pe.optional.address_of_entry_point)
    );
    println!("seeds_code         {}", c.seeds_code.len());
    for (n, v) in &c.seeds_code {
        println!("  {n:<28} {v:#x}");
    }
    println!("seeds_skipped      {}", c.seeds_skipped.len());
    for s in &c.seeds_skipped {
        println!("  {:<28} {:#x} ({})", s.name, s.va, s.reason);
    }
    println!("functions          {}", c.functions);
    println!("blocks             {}", c.blocks);
    println!("instructions       {}", c.instructions);
    println!("decode_failures    {}", c.decode_failures);
    for va in &c.fail_samples {
        println!("  fail_at {va:#x}");
    }
    println!("out_of_text_flow   {}", c.out_of_text_flow);
    println!("out_of_text_calls  {}", c.out_of_text_calls);
    println!("direct_calls       {}", c.direct_calls);
    println!("direct_jumps       {}", c.direct_jumps);
    println!("cond_branches      {}", c.conditional_branches);
    println!("returns            {}", c.returns);
    println!("import_calls       {}", c.import_calls);
    println!("import_jumps       {}", c.import_jumps);
    println!("indirect_calls_oth {}", c.indirect_calls_other);
    println!("indirect_jumps_oth {}", c.indirect_jumps_other);
    println!("far_transfers      {}", c.far_transfers);
    println!("interrupts         {}", c.interrupts);
    if mnemonics {
        let mut v: Vec<_> = c.mnemonics.iter().collect();
        v.sort_by(|a, b| b.1.cmp(a.1).then(a.0.cmp(b.0)));
        println!("mnemonics          {}", v.len());
        for (m, n) in v {
            println!("  {m:<16} {n}");
        }
    }
    Ok(())
}

/// `reloc-seeds FILE`: the seed VAs (one `0x` hex VA per line, the `fe-lift --seeds` file format) on stdout;
/// the counts on stderr. The values that are in code but not a `.pdata` start are counted, and are written
/// (instead of the seeds, for inspection only) with `--not-function`.
fn reloc_seeds(path: &str, list_not_function: bool) -> Result<(), String> {
    let data = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    let pe = Pe::parse(&data).map_err(|e| format!("{path}: {e}"))?;
    let r = relocseeds::reloc_seeds(&pe)?;
    eprintln!("reloc_slots        {}", r.slots);
    eprintln!("reloc_unreadable   {}", r.unreadable_slots);
    eprintln!("reloc_in_code      {}", r.in_code);
    eprintln!("reloc_seeds        {}", r.seeds.len());
    eprintln!("reloc_not_function {}", r.not_function.len());
    let list = if list_not_function { &r.not_function } else { &r.seeds };
    for v in list {
        println!("{v:#x}");
    }
    Ok(())
}

/// `vcall-thunks FILE`: the candidates of decision 0100 (shape, relocation reference, outside `.pdata`, anchored start) one per line
/// on stdout (`0xVA len pre shape reached|seed`), where `reached` is a thunk that a function of the closure of the `.pdata` starts and
/// the 0051 thunks flows into (the guard leaves it out) and `seed` is one `fe-lift --pdata` takes. The counts go to stderr.
fn vcall_thunks(path: &str) -> Result<(), String> {
    let data = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    let pe = Pe::parse(&data).map_err(|e| format!("{path}: {e}"))?;
    let all = ss_decode::adjustor::vcall_thunks(&pe)?;
    let base = ss_decode::analyze_with_pdata_adjustors(&pe)?;
    let seeds = ss_decode::adjustor::vcall_seeds(&pe, &base)?;
    eprintln!("vcall_candidates   {}", all.len());
    eprintln!("vcall_seeds        {}", seeds.len());
    for t in &all {
        let k = if seeds.contains(&t.va) { "seed" } else { "reached" };
        println!("{:#x} {} {} {} {k}", t.va, t.len, t.pre, t.shape);
    }
    Ok(())
}

/// `setjmp-entries FILE`: the function entries that hold a `call` of the guest's setjmp (decision 0100), one `0x` VA per line on stdout.
/// The `omit` list of a plug-in takes them (Issue #1370): their code is lifted in C, where the landing is registered.
fn setjmp_entries(path: &str) -> Result<(), String> {
    let data = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    let pe = Pe::parse(&data).map_err(|e| format!("{path}: {e}"))?;
    let text = Text::from_pe(&pe)?;
    let a = analyze_with_pdata(&pe)?;
    let landings = ss_decode::setjmp::landings(&text, &a.insns, &a.resolved);
    for va in ss_decode::setjmp::caller_entries(&a.functions, &landings) {
        println!("{va:#x}");
    }
    Ok(())
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    if args.len() == 3 && args[1] == "setjmp-entries" {
        return match setjmp_entries(&args[2]) {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("error: {e}");
                ExitCode::FAILURE
            }
        };
    }
    if args.len() == 3 && args[1] == "vcall-thunks" {
        return match vcall_thunks(&args[2]) {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("error: {e}");
                ExitCode::FAILURE
            }
        };
    }
    let not_fn = args.len() == 4 && args[3] == "--not-function";
    if (args.len() == 3 || not_fn) && args[1] == "reloc-seeds" {
        return match reloc_seeds(&args[2], not_fn) {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("error: {e}");
                ExitCode::FAILURE
            }
        };
    }
    if args.len() == 3 && args[1] == "jmp-reg" {
        return match jmp_reg(&args[2]) {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("error: {e}");
                ExitCode::FAILURE
            }
        };
    }
    if args.len() == 3 && args[1] == "code-refs" {
        return match code_refs(&args[2]) {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("error: {e}");
                ExitCode::FAILURE
            }
        };
    }
    let mnemonics = args.iter().any(|a| a == "--mnemonics");
    let pdata = args.iter().any(|a| a == "--pdata");
    let adjustors = args.iter().any(|a| a == "--adjustors");
    let reloc = args.iter().any(|a| a == "--reloc-seeds");
    let pos: Vec<&String> = args.iter().skip(1).filter(|a| !a.starts_with("--")).collect();
    if pos.len() != 2 || pos[0] != "closure" || (adjustors && !pdata) {
        return usage();
    }
    match run(pos[1], mnemonics, pdata, adjustors, reloc) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("error: {e}");
            ExitCode::FAILURE
        }
    }
}
