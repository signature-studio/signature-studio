//! Verify the #2756 audit snapshot against the actual PE imports. tools/harness/run-engine-gates.sh (run by
//! .github/workflows/ci.yml) sets FLENGINE_PE and runs this crate's tests; there both Python DLLs are mandatory.
//! Elsewhere the test skips when neither DLL is extracted.

use ss_pe::{ImportSymbol, Pe};
use std::{collections::BTreeSet, fs, path::Path};

const PYTHON: &str = "python312.dll";
const VCRUNTIME: &str = "vcruntime140.dll";
const SNAPSHOT: &str = include_str!("../../ss-build/tests/ss_ucrt_stdio_imports.tsv");

#[test]
fn python_crt_audit_snapshot_matches_real_images() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../out-app/host-extra/resources/Shared/Python");
    if std::env::var_os("FLENGINE_PE").is_none() && !dir.join(PYTHON).exists() && !dir.join(VCRUNTIME).exists() {
        eprintln!("SKIPPED: no extracted Python DLLs at {}", dir.display());
        return;
    }

    let (_, blocks) = SNAPSHOT.split_once("# python312.dll\n").expect("Python audit block");
    let (python, vcruntime) = blocks
        .split_once("# vcruntime140.dll\n")
        .expect("VC runtime audit block");
    for (image, block) in [(PYTHON, python), (VCRUNTIME, vcruntime)] {
        let path = dir.join(image);
        let bytes = fs::read(&path).unwrap_or_else(|err| panic!("{}: {err}", path.display()));
        let pe = Pe::parse(&bytes).unwrap_or_else(|err| panic!("{image}: {err}"));
        let mut actual = BTreeSet::new();
        for (imports, kind) in [(pe.imports(), "static"), (pe.delay_imports(), "delay")] {
            for import in imports.unwrap_or_else(|err| panic!("{image}: {kind} imports: {err}")) {
                let dll = import.dll.to_ascii_lowercase();
                if !matches!(
                    dll.as_str(),
                    "api-ms-win-crt-stdio-l1-1-0.dll" | "api-ms-win-crt-filesystem-l1-1-0.dll"
                ) {
                    continue;
                }
                for entry in import.entries {
                    let (symbol, suffix) = match entry.symbol {
                        ImportSymbol::Name { name, .. } => (name, "name"),
                        ImportSymbol::Ordinal(n) => (format!("#{n}"), "ordinal"),
                    };
                    actual.insert(format!("{dll}\t{symbol}\t{kind}-{suffix}"));
                }
            }
        }
        let expected: BTreeSet<_> = block
            .lines()
            .map(|row| row.split('\t').take(3).collect::<Vec<_>>().join("\t"))
            .collect();
        assert_eq!(expected.len(), block.lines().count(), "{image}: duplicate audit rows");
        assert_eq!(actual, expected, "{image}: in-scope PE import audit changed");
    }
}
