use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

struct TempFiles(Vec<PathBuf>);

impl Drop for TempFiles {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = fs::remove_file(path);
        }
    }
}

/// Issue #3041 (Type-B B1-2): the CRT layer over the C library, run natively (ucrt_musl_abi_harness.c, with runtime/ss_crt_vital.c, ss_ucrt_stdio.c, ss_vfs.c and
/// ss_wall_dlg1.c, linked with -lm). The checks: the scanf engine (__stdio_common_vsscanf and __stdio_common_vswscanf: the integer, float, string, set, %n, suppressed and secure
/// conversions, the widths, the EOF and matching-failure results, and a floating-point token longer than 127 units); the text mode
/// (no _O_BINARY, an fopen mode without b: CR LF reads as LF and LF writes as CR LF, with a CR pushed back by getc; the access hints R and S; a name past the limit
/// as EINVAL); the narrow names of code page 1252 (0xE9 and 0x80 open the wide names U+00E9 and U+20AC); wcsftime (every C99 conversion, the E modifier, the
/// invalid conversions, a unit that is not ASCII, and the buffer limit); the convert functions (mbstowcs and wcstombs, with EILSEQ for a byte of 0x80; strtof,
/// _strtoi64, _strtoui64, _wtoi, _wtol and wcstod); the _mbs functions; qsort_s and bsearch_s; and the math functions (a round trip for each family, and the C99
/// functions fma, the logb family, scalbn, the long results of lrint and lround, remquo, nan, and nexttoward). The harness prints "ok" when every check passes; a
/// failed check prints its line and exits 1.
#[test]
fn crt_scanf_text_mode_narrow_names_wcsftime_and_convert_run_natively() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/ucrt_musl_abi_harness.c");
    let bin_path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("../../../.tmp-ucrt-musl-abi-{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![bin_path.clone()]);

    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-Wno-attributes",
            "-Wno-deprecated-declarations",
            "-Wno-maybe-uninitialized",
            "-Wno-unused-parameter",
        ])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&harness)
        .arg(runtime_dir.join("ss_crt_vital.c"))
        .arg(runtime_dir.join("ss_ucrt_stdio.c"))
        .arg(runtime_dir.join("ss_vfs.c"))
        .arg(runtime_dir.join("ss_wall_dlg1.c"))
        .arg(runtime_dir.join("ss_x87ctl.c"))
        .arg("-o")
        .arg(&bin_path)
        .arg("-lm")
        .output()
        .expect("invoke cc to compile the ucrt_musl_abi harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path).output().expect("run the ucrt_musl_abi harness");
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success() && stdout.trim() == "ok",
        "ucrt_musl_abi harness failed (status {:?}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        run.status,
    );
}

/// Issue #3041 (Type-B B1-2): a runtime handler answers a guest import only through a row. Every handler that ss_crt_vital.h and ss_ucrt_stdio.h declare has a row
/// of ship6-imports.txt (the third column) or of TABLE (imports_table.rs), and every row of the Issue #3041 block (the lines after the marker
/// "# Issue #3041 (Type-B" up to the next "# Issue #" header, as ship6-imports.txt is appended to) names a handler that ss_crt_vital.c or ss_ucrt_stdio.c defines.
#[test]
fn crt_handlers_are_reachable_from_an_import_row() {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let runtime = manifest.join("../../runtime");
    let seeds = fs::read_to_string(manifest.join("../../harness/seeds/ship6-imports.txt")).unwrap();
    let table = fs::read_to_string(manifest.join("../ss-wasmgen/src/imports_table.rs")).unwrap();

    for header in ["ss_crt_vital.h", "ss_ucrt_stdio.h"] {
        let text = fs::read_to_string(runtime.join(header)).unwrap();
        let handlers: Vec<&str> = text
            .lines()
            .filter_map(|line| line.strip_prefix("void "))
            .filter_map(|line| line.strip_suffix("(void);"))
            .filter(|name| name.starts_with("ss_imp_"))
            .collect();
        assert!(!handlers.is_empty(), "{header}: no handler is declared");
        for handler in handlers {
            let seed_row = seeds
                .lines()
                .any(|line| line.split_whitespace().nth(2) == Some(handler));
            let table_row = table.contains(&format!("\"{handler}\""));
            assert!(
                seed_row || table_row,
                "{header}: {handler} has no row that routes a guest import to it"
            );
        }
    }

    let defined = format!(
        "{}{}",
        fs::read_to_string(runtime.join("ss_crt_vital.c")).unwrap(),
        fs::read_to_string(runtime.join("ss_ucrt_stdio.c")).unwrap()
    );
    let block: Vec<&str> = seeds
        .lines()
        .skip_while(|line| !line.starts_with("# Issue #3041 (Type-B"))
        .skip(1)
        .take_while(|line| !line.starts_with("# Issue #"))
        .filter(|line| !line.starts_with('#') && !line.trim().is_empty())
        .collect();
    assert!(!block.is_empty(), "ship6-imports.txt: the Issue #3041 rows");
    for row in block {
        let cols: Vec<&str> = row.split_whitespace().collect();
        assert_eq!(cols.len(), 3, "a row of Issue #3041 is `<dll> <API> <function>`: {row}");
        assert_eq!(
            cols[2],
            format!("ss_imp_{}", cols[1]),
            "{row}: the function is named after the API"
        );
        assert!(
            defined.contains(&format!("void {}(void)", cols[2])),
            "{row}: no definition in ss_crt_vital.c or ss_ucrt_stdio.c"
        );
    }
}
