//! ss-build (decision 0412): the engine steps of deploy.yml as one program. Each process gets the arguments the
//! deploy step gave it, and the working directory is the repository root, so the source paths the compiler sees
//! (and the strings it puts in the wasm) are the same as before. The lists and argument files stay where they are.
//!
//! usage: ss-build engine | extract | external | tables | bundle | upload [--no-prune] | prune | endpoint
//! The plans (the stages and steps in run order) are functions that the tests compare with tests/plan/*.txt.

use std::collections::BTreeSet;
use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;

mod plugins;

const OUT_APP_DIR: &str = "lift/out-app";
const HARNESS_DIR: &str = "lift/harness";
/// Issue #1362: the FL Cloud offline page of the installer (System\Internet, taken with the resources of an Issue that has the `resources` label). A lazy file of the bundle when it is there: the
/// Browser panel's face shows it after the Navigate of the cloud tab (app/src/ui/webview2-surface.ts). Nothing is packed when it is not there.
const OFFLINE_PAGE_SRC: &str = "lift/out-app/host-extra/resources/System/Internet/error-offline.html";
/// the verified expanded installer tree (MANIFEST.tsv): the lazy install tree of the bundle is packed from it (decision 0314, L-127)
const VFS_TREE_SRC: &str = "lift/out-app/host-extra/resources";
/// where the lazy install tree is packed (pack-lazy-tree.mjs): its index, its tree.json and its chunk objects (br/, raw/), before the seed pack is made
const VFS_TREE_OUT: &str = "lift/out-app/vfs-tree";
/// the index of the lazy install tree in the bundle's raw layout: `<KEY_PREFIX>/vfs-index.bin` (its chunk objects `<KEY_PREFIX>/<sha256>.chk` are beside it)
const VFS_INDEX_FILE: &str = "lift/out-app/bundle/raw/ss-Oz/vfs-index.bin";
const OFFLINE_PAGE_PATH: &str = "resources/System/Internet/error-offline.html";
const R2_BUCKET: &str = "s3://signature-studio-assets/";
const R2_BUCKET_NAME: &str = "signature-studio-assets";
const ARTIFACT_BUCKET: &str = "s3://signature-studio-artifacts/";
/// The external plugins' installers (keys of ci/artifacts.lock) that `external` takes, one per line. The other rows of the lock are not taken here.
/// tools/external-inputs/check.mjs and the external steps of agent.yml read the same file.
const EXTERNAL_INSTALLERS: &str = include_str!("../../../../ci/external-installers.txt");
const INSTALLER: &str = "s3://signature-studio-artifacts/installers/flstudio_win64_26.1.7.5653.exe";
const RUST_RT_LIB: &str = "lift/target/wasm32-unknown-unknown/release/libss_rt_rust.a";
const RUST_RT_FORCE_SYMS: [&str; 18] = [
    "ss_reg_restore_saved",
    "ss_kept_file_put",
    "ss_kept_file_del",
    "ss_kept_dir_make",
    "ss_imp_RegDeleteKeyExW",
    "ss_cursor_picture",
    "ss_cursor_load_named",
    "ss_icon_group_pick",
    "ss_res_version_block",
    "ss_res_version_block_of",
    "ss_res_version_block_from_pe",
    "ss_res_cursor_group_ok",
    "ss_res_cursor_group_ok_at",
    "ss_imp_LockResource",
    "ss_rt_path_parse",
    "ss_rt_wild_match",
    "ss_rt_is_windows_device",
    "ss_rt_img_decode",
];
const INTERP_LIB: &str = "lift/crates/ss-interp/target/wasm32-unknown-unknown/release/libss_interp.a";
const BLEND2D_REV: &str = "a7f947677e85441abe1769586d3bb935b4086a07";
/// The SHA-256 of the GitHub archive of BLEND2D_REV. GitHub can regenerate an archive, so a mismatch is a failed attempt
/// and the value is not changed to match (Issue #1374).
const BLEND2D_TARBALL_SHA256: &str = "391a57ad2508ab2291ad04b39b0a82d78473662b6d3029dbaf18de06165ea1f0";
/// The attempts of the archive fetch (the first one included) and the waits after the failed ones (none after the last).
const BLEND2D_ATTEMPTS: usize = 4;
const BLEND2D_WAITS: [Duration; 3] = [
    Duration::from_secs(10),
    Duration::from_secs(30),
    Duration::from_secs(60),
];
const BLEND2D_SRC: &str = "lift/out-app/b2d-src/src";
const BLEND2D_LIB: &str = "lift/out-app/b2d/build/libblend2d.a";
/// The flags of the bare `clang++` line for each Blend2D source (zero `emcc`, full WASM SIMD128 + atomics + `-O3`).
const BLEND2D_CXX_FLAGS: [&str; 25] = [
    "--target=wasm32-unknown-emscripten",
    "-fignore-exceptions",
    "-mllvm",
    "-combiner-global-alias-analysis=false",
    "-mllvm",
    "-disable-lsr",
    "-fno-exceptions",
    "-fno-rtti",
    "-msimd128",
    "-matomics",
    "-mbulk-memory",
    "-O3",
    "-DNDEBUG",
    "-std=gnu++11",
    "-fvisibility=hidden",
    "-Wall",
    "-Wextra",
    "-fno-math-errno",
    "-fno-trapping-math",
    "-fno-finite-math-only",
    "-fno-threadsafe-statics",
    "-DBL_STATIC",
    "-DBL_BUILD_NO_JIT",
    "-fmerge-all-constants",
    "-ftree-vectorize",
];
const ENGINE_DIRS: [&str; 10] = [
    "obj/rt", "obj/h", "obj/fle", "obj/mod", "obj/b2d", "web", "hyb", "seed", "dll", "bundle",
];

enum Step {
    Mkdir(Vec<String>),
    Run(Vec<String>),
    /// a compiler call that makes the object (the second argument is the source, the third the object); its object is kept in OBJ_CACHE_DIR (Issue #1568)
    Compile(Vec<String>, String, String),
    /// bare wasm-ld link: base argv (wasm-ld + @link.rsp + fixed objs), exports.rsp (stripped of -Wl,); libss_interp.a and sysroot CRT/libs appended at run time
    Link(Vec<String>, String),
    /// builds `lift/crates/ss-interp` staticlib for wasm32-unknown-unknown with atomics+bulk-memory+simd128
    BuildInterp,
    /// the arguments are the command's, then one argument per line of the file (read when the step runs: the file is generated)
    RunLines(Vec<String>, String),
    /// the arguments are the command's, then the lines of pack.args (read when the step runs)
    RunPack(Vec<String>),
    /// the arguments are the command's, with stdin read from the file (e.g. `patch -p1 < file.patch`)
    RunStdin(Vec<String>, String),
    RemoveFile(String),
    RemoveDir(String),
    /// fetches the pinned archive URL to the local tarball path and verifies its SHA-256
    Fetch(String, String, String),
    /// checks the Blend2D source list against every `.cpp` under BLEND2D_SRC
    CheckSources(String),
    CopyDlls,
    Copy(String, String),
    /// the plugin tables under lift/out-app/plugins (with the bases when true)
    Generate(bool),
    /// emits `lift/out-app/bundle/raw/ss-Oz/build-stats.json` (AOT coverage + bundle transfer sizes)
    WriteBuildStats,
    /// removes stale objects from s3://signature-studio-assets/ not referenced by the newly uploaded manifest.json (L-103)
    PruneR2Assets,
}

struct Stage {
    name: String,
    steps: Vec<Step>,
    parallel: bool,
}

impl Step {
    #[cfg(test)]
    fn show(&self) -> String {
        match self {
            Step::Mkdir(dirs) => format!("mkdir -p {}", dirs.join(" ")),
            Step::Run(argv) => argv.join(" "),
            Step::Compile(argv, _, _) => argv.join(" "),
            Step::Link(argv, exports_rsp) => format!("{} @exports {exports_rsp} {RUST_RT_LIB} {INTERP_LIB}", argv.join(" ")),
            Step::BuildInterp => format!("cargo build --release --locked --target wasm32-unknown-unknown --manifest-path lift/crates/ss-interp/Cargo.toml -> {INTERP_LIB}"),
            Step::RunLines(argv, file) => format!("{} @lines {file}", argv.join(" ")),
            Step::RunPack(argv) => format!("{} @lines {}/pack.args", argv.join(" "), plugins::OUT_DIR),
            Step::RunStdin(argv, stdin_file) => format!("{} < {stdin_file}", argv.join(" ")),
            Step::RemoveFile(path) => format!("rm -f {path}"),
            Step::RemoveDir(dir) => format!("rm -rf {dir}"),
            Step::Fetch(url, tarball, sha) => format!("fetch {url} to {tarball} (sha256 {sha})"),
            Step::CheckSources(list_file) => format!("check {list_file} against the .cpp files under {BLEND2D_SRC}"),
            Step::CopyDlls => format!("copy {OUT_APP_DIR}/gen/dll/*.dll and {OUT_APP_DIR}/host/binaries/win64/FLEngine_x64.dll to {OUT_APP_DIR}/dll/"),
            Step::Copy(from, to) => format!("copy {from} to {to}"),
            Step::Generate(with_bases) => format!("plugins: tables under {} from lift/plugins/*/plugin.tsv (bases: {with_bases})", plugins::OUT_DIR),
            Step::WriteBuildStats => format!("write {OUT_APP_DIR}/bundle/raw/ss-Oz/build-stats.json"),
            Step::PruneR2Assets => format!(
                "prune stale {R2_BUCKET} objects not referenced by {OUT_APP_DIR}/bundle/raw/ss-Oz/manifest.json"
            ),
        }
    }
}

fn words(path: &str) -> Result<Vec<String>, String> {
    let text = fs::read_to_string(path).map_err(|e| format!("{path}: {e}"))?;
    Ok(text.split_whitespace().map(String::from).collect())
}

fn lines(path: &str) -> Result<Vec<String>, String> {
    let text = fs::read_to_string(path).map_err(|e| format!("{path}: {e}"))?;
    Ok(text.lines().map(String::from).collect())
}

fn sorted(mut items: Vec<String>) -> Vec<String> {
    items.sort();
    items
}

fn stem(path: &str) -> &str {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.rsplit_once('.').map_or(name, |(s, _)| s)
}

fn rt_sources() -> Result<Vec<String>, String> {
    let mut names = Vec::new();
    for entry in fs::read_dir("lift/runtime").map_err(|e| format!("lift/runtime: {e}"))? {
        let name = entry
            .map_err(|e| e.to_string())?
            .file_name()
            .to_string_lossy()
            .into_owned();
        if name.starts_with("ss_") && name.ends_with(".c") {
            names.push(format!("lift/runtime/{name}"));
        }
    }
    Ok(sorted(names))
}

fn compile_unit(flags: &str, extra: &[&str], src: &str, obj: &str) -> Step {
    let mut argv: Vec<String> = vec!["clang".into(), "-c".into(), format!("@{flags}")];
    argv.extend(extra.iter().map(|s| s.to_string()));
    argv.push(src.into());
    argv.push("-o".into());
    argv.push(obj.into());
    Step::Compile(argv, src.into(), obj.into())
}

/// The sources of Blend2D in the order of the upstream build (the list is data; CheckSources compares it with the tree).
fn blend2d_list_file() -> String {
    format!("{HARNESS_DIR}/b2d1/blend2d-sources.txt")
}

/// (source, object) for each line of the list. The object keeps the source's relative path and name (`x.cpp.o`).
fn blend2d_units() -> Result<Vec<(String, String)>, String> {
    Ok(lines(&blend2d_list_file())?
        .into_iter()
        .map(|rel| (format!("{BLEND2D_SRC}/{rel}"), format!("{OUT_APP_DIR}/b2d/obj/{rel}.o")))
        .collect())
}

/// The GitHub archive (a tarball of the commit's tree, with one top-level directory that `tar` strips).
fn blend2d_archive_url() -> String {
    format!("https://github.com/blend2d/blend2d/archive/{BLEND2D_REV}.tar.gz")
}

/// Kept under OUT_APP_DIR, which is git-ignored (`lift/out*/`).
fn blend2d_tarball() -> String {
    format!("{OUT_APP_DIR}/blend2d-{BLEND2D_REV}.tar.gz")
}

/// One download with curl. `-f` makes an HTTP error (403, 404) a failure, and `--max-time` makes a stalled transfer one too
/// (so that it is retried, not left to the job's time limit). The message is curl's last line on stderr.
fn curl_fetch(url: &str, path: &str) -> Result<(), String> {
    let out = Command::new("curl")
        .args(["-sSLf", "--connect-timeout", "30", "--max-time", "600", "-o", path, url])
        .output()
        .map_err(|e| format!("curl: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    let line = stderr
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .unwrap_or_default()
        .trim();
    Err(format!("curl {}: {line}", out.status))
}

/// Puts the archive at `tarball`, unless a tarball with the SHA-256 `sha` is there already. An attempt is `fetch(url, part)`
/// and then the SHA-256 check of `part`, where `part` is `<tarball>.part` until the check passes. A failed attempt is
/// retried after its wait (BLEND2D_WAITS), up to BLEND2D_ATTEMPTS.
fn blend2d_fetch_with(
    url: &str,
    tarball: &str,
    sha: &str,
    fetch: &mut dyn FnMut(&str, &str) -> Result<(), String>,
    wait: &mut dyn FnMut(Duration),
) -> Result<(), String> {
    if Path::new(tarball).is_file() {
        match sha256_hex(tarball) {
            Ok(got) if got == sha => {
                println!("blend2d: {tarball} has the SHA-256 of {BLEND2D_REV}: not fetched");
                return Ok(());
            }
            Ok(got) => eprintln!("ss-build: {tarball} has SHA-256 {got}, expected {sha}: discarded"),
            Err(message) => eprintln!("ss-build: {tarball}: {message}: discarded"),
        }
        fs::remove_file(tarball).map_err(|e| format!("{tarball}: {e}"))?;
    }
    let part = format!("{tarball}.part");
    let mut attempt = 1;
    while let Err(message) = fetch(url, &part).and_then(|()| {
        let got = sha256_hex(&part)?;
        if got == sha {
            Ok(())
        } else {
            Err(format!("SHA-256 {got}, expected {sha}"))
        }
    }) {
        let _ = fs::remove_file(&part);
        if attempt == BLEND2D_ATTEMPTS {
            eprintln!("ss-build: blend2d attempt {attempt}/{BLEND2D_ATTEMPTS} failed ({url}): {message}; giving up");
            return Err(format!("blend2d: no archive after {BLEND2D_ATTEMPTS} attempts"));
        }
        let pause = BLEND2D_WAITS[attempt - 1];
        eprintln!(
            "ss-build: blend2d attempt {attempt}/{BLEND2D_ATTEMPTS} failed ({url}): {message}; waiting {} s",
            pause.as_secs()
        );
        wait(pause);
        attempt += 1;
    }
    fs::rename(&part, tarball).map_err(|e| format!("{part} to {tarball}: {e}"))
}

/// The archive of the fixed commit, unpacked fresh each time (the old tree is removed), then the patch and the check.
fn blend2d_source_steps() -> Vec<Step> {
    let src = format!("{OUT_APP_DIR}/b2d-src");
    vec![
        Step::Mkdir(vec![OUT_APP_DIR.into()]),
        Step::Fetch(blend2d_archive_url(), blend2d_tarball(), BLEND2D_TARBALL_SHA256.into()),
        Step::RemoveDir(src.clone()),
        Step::Mkdir(vec![src.clone()]),
        Step::Run(vec![
            "tar".into(),
            "-xzf".into(),
            blend2d_tarball(),
            "-C".into(),
            src.clone(),
            "--strip-components=1".into(),
        ]),
        Step::RunStdin(
            vec!["patch".into(), "-p1".into(), "-d".into(), src.clone()],
            format!("{HARNESS_DIR}/b2d1/b2d3-compop.patch"),
        ),
        Step::RunStdin(
            vec!["patch".into(), "-p1".into(), "-d".into(), src.clone()],
            format!("{HARNESS_DIR}/b2d1/b2d4-tick.patch"),
        ),
        Step::CheckSources(blend2d_list_file()),
    ]
}

fn blend2d_dirs(units: &[(String, String)]) -> Vec<String> {
    let mut dirs: Vec<String> = units
        .iter()
        .filter_map(|(_, obj)| Path::new(obj).parent().map(|dir| dir.display().to_string()))
        .collect();
    dirs.push(
        Path::new(BLEND2D_LIB)
            .parent()
            .map(|dir| dir.display().to_string())
            .unwrap_or_default(),
    );
    dirs.sort();
    dirs.dedup();
    dirs
}

fn blend2d_compile_steps(units: &[(String, String)]) -> Vec<Step> {
    units
        .iter()
        .map(|(src, obj)| {
            let mut argv: Vec<String> = vec!["clang++".into()];
            argv.extend(BLEND2D_CXX_FLAGS.iter().map(|flag| flag.to_string()));
            argv.extend(["-c".to_string(), src.clone(), "-o".to_string(), obj.clone()]);
            Step::Compile(argv, src.clone(), obj.clone())
        })
        .collect()
}

fn blend2d_archive_steps(units: &[(String, String)]) -> Vec<Step> {
    let mut ar_args: Vec<String> = vec!["llvm-ar".into(), "qcs".into(), BLEND2D_LIB.into()];
    ar_args.extend(units.iter().map(|(_, obj)| obj.clone()));
    vec![Step::RemoveFile(BLEND2D_LIB.into()), Step::Run(ar_args)]
}

fn check_blend2d_sources(list_file: &str) -> Result<(), String> {
    fn collect(dir: &str, rel: &str, found: &mut Vec<String>) -> Result<(), String> {
        for entry in fs::read_dir(dir).map_err(|e| format!("{dir}: {e}"))? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let rel_path = if rel.is_empty() {
                name.clone()
            } else {
                format!("{rel}/{name}")
            };
            let path = entry.path();
            if path.is_dir() {
                collect(&path.display().to_string(), &rel_path, found)?;
            } else if name.ends_with(".cpp") {
                found.push(rel_path);
            }
        }
        Ok(())
    }
    let listed = sorted(lines(list_file)?);
    let mut found = Vec::new();
    collect(BLEND2D_SRC, "", &mut found)?;
    let found = sorted(found);
    if listed == found {
        Ok(())
    } else {
        Err(format!(
            "{list_file} lists {} sources, the .cpp files under {BLEND2D_SRC} are {}",
            listed.len(),
            found.len()
        ))
    }
}

fn plan(bin: &str) -> Result<Vec<Stage>, String> {
    plan_with(bin, &plugins::keys()?)
}

/// The stages of the Zero-Clift engine build.
fn plan_with(bin: &str, _keys: &[String]) -> Result<Vec<Stage>, String> {
    let ss_wasmgen = format!("{bin}/ss-wasmgen");
    let mut stages = vec![Stage {
        name: "plugins".into(),
        steps: vec![Step::Generate(true)],
        parallel: false,
    }];
    stages.push(Stage {
        name: "interp".into(),
        steps: vec![Step::BuildInterp],
        parallel: false,
    });
    let units = blend2d_units()?;
    let mut blend2d_steps = blend2d_source_steps();
    blend2d_steps.push(Step::Mkdir(blend2d_dirs(&units)));
    stages.push(Stage {
        name: "blend2d".into(),
        steps: blend2d_steps,
        parallel: false,
    });
    stages.push(Stage {
        name: "blend2d-compile".into(),
        steps: blend2d_compile_steps(&units),
        parallel: true,
    });
    stages.push(Stage {
        name: "blend2d-archive".into(),
        steps: blend2d_archive_steps(&units),
        parallel: false,
    });

    let mut gen_steps = vec![Step::Mkdir(
        ENGINE_DIRS.iter().map(|dir| format!("{OUT_APP_DIR}/{dir}")).collect(),
    )];
    let gen_args = vec![
        ss_wasmgen.clone(),
        "gen-tables".into(),
        "--modules".into(),
        format!("{}/modules.tsv", plugins::OUT_DIR),
        "--ss-args".into(),
        format!("{HARNESS_DIR}/b2d2/ss.args"),
        "--core-hyb".into(),
        format!("{HARNESS_DIR}/hyb/hyb-args.tsv"),
        "--host".into(),
        format!("{OUT_APP_DIR}/host"),
        "--out".into(),
        format!("{OUT_APP_DIR}/gen"),
        "--extra-rows".into(),
        format!("{HARNESS_DIR}/sigengine-rows.txt"),
        "--c-imports".into(),
        format!("{HARNESS_DIR}/hyb/c-imports-engine.txt"),
        "--out-rsp".into(),
        format!("{OUT_APP_DIR}/exports.rsp"),
    ];
    gen_steps.push(Step::Run(gen_args));
    gen_steps.push(Step::CopyDlls);
    stages.push(Stage {
        name: "gen".into(),
        steps: gen_steps,
        parallel: false,
    });

    let (rt_flags, h_flags) = (
        format!("{HARNESS_DIR}/web/cflags-rt.args"),
        format!("{HARNESS_DIR}/web/cflags-h.args"),
    );
    let unit_flags = format!("{HARNESS_DIR}/web/cflags-u.args");
    let mut compile = Vec::new();
    let mut rt_objs = Vec::new();
    for src in rt_sources()? {
        let obj_path = format!("{OUT_APP_DIR}/obj/rt/{}.o", stem(&src));
        compile.push(compile_unit(&rt_flags, &[], &src, &obj_path));
        rt_objs.push(obj_path);
    }
    let mut h_objs = Vec::new();
    let main_two = format!("{HARNESS_DIR}/two/main_two.c");
    let obj_path = format!("{OUT_APP_DIR}/obj/h/main_two.o");
    compile.push(compile_unit(&h_flags, &["-DSS_FRUITY=1"], &main_two, &obj_path));
    h_objs.push(obj_path);
    for src in words(&format!("{HARNESS_DIR}/two/harness-inputs.txt"))? {
        let obj_path = format!("{OUT_APP_DIR}/obj/h/{}.o", stem(&src));
        compile.push(compile_unit(&h_flags, &[], &src, &obj_path));
        h_objs.push(obj_path);
    }
    let common = format!("{OUT_APP_DIR}/gen/common.c");
    let common_obj = format!("{OUT_APP_DIR}/obj/mod/common.o");
    compile.push(compile_unit(&unit_flags, &[], &common, &common_obj));
    let b2d_swap = format!("{HARNESS_DIR}/b2d1/b2d_swap.cpp");
    compile.push(Step::Compile(
        vec![
            "clang++".into(),
            format!("@{HARNESS_DIR}/web/cflags-b2d.args"),
            b2d_swap.clone(),
        ],
        b2d_swap,
        format!("{OUT_APP_DIR}/obj/b2d/b2d_swap.o"),
    ));
    compile.push(Step::Run(vec![
        "cargo".into(),
        "rustc".into(),
        "--release".into(),
        "--locked".into(),
        "--target".into(),
        "wasm32-unknown-unknown".into(),
        "--manifest-path".into(),
        "lift/Cargo.toml".into(),
        "-p".into(),
        "ss-rt-rust".into(),
        "--lib".into(),
        "--".into(),
        "-C".into(),
        "target-feature=+atomics,+bulk-memory,+mutable-globals,+simd128".into(),
        "-C".into(),
        "opt-level=3".into(),
        "-C".into(),
        "panic=abort".into(),
        "-C".into(),
        "codegen-units=1".into(),
        "-C".into(),
        "strip=debuginfo".into(),
    ]));
    let name = format!(
        "compile (rt {}, h {}, common 1, b2d 1, rust 1; total {})",
        rt_objs.len(),
        h_objs.len(),
        compile.len()
    );
    stages.push(Stage {
        name,
        steps: compile,
        parallel: true,
    });

    let mut link_argv = vec!["wasm-ld".into(), format!("@{HARNESS_DIR}/web/link.rsp")];
    link_argv.extend(sorted(h_objs));
    link_argv.push(common_obj);
    link_argv.extend(sorted(rt_objs));
    stages.push(Stage {
        name: "link".into(),
        steps: vec![Step::Link(link_argv, format!("{OUT_APP_DIR}/exports.rsp"))],
        parallel: false,
    });

    // Keep -g in this intermediate pass: hybrid writes the function-name table before it strips the shipped Wasm.
    let mut wasm_opt_argv = vec!["wasm-opt".to_string()];
    wasm_opt_argv.extend(
        lines(&format!("{HARNESS_DIR}/web/wasm-opt-c.cmd"))?
            .into_iter()
            .map(|arg| if arg == "-O2" { "-O3".to_string() } else { arg }),
    );
    stages.push(Stage {
        name: "wasm-opt".into(),
        steps: vec![Step::Run(wasm_opt_argv)],
        parallel: false,
    });

    let hybrid_cmd = format!("{}/hybrid.cmd", plugins::OUT_DIR);
    let func_names = format!("{OUT_APP_DIR}/hyb/wasm-func-names.tsv");
    stages.push(Stage {
        name: "hybrid".into(),
        steps: vec![
            Step::RunLines(vec![ss_wasmgen], hybrid_cmd),
            Step::Copy(func_names, format!("{OUT_APP_DIR}/gen/wasm-func-names.tsv")),
        ],
        parallel: false,
    });
    Ok(stages)
}

fn exec(cmd: &mut Command, label: &str) -> Result<(), String> {
    let status = cmd.status().map_err(|e| format!("{label}: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("{label}: {status}"))
    }
}

/// Issue #1568 (c): the objects of the compile steps (compile_unit, blend2d_compile_steps) are kept here, each under the key of its inputs: the
/// compiler's version, the arguments (with the contents of their @files), the source's content and the contents of the headers the compile read
/// (its make dependency file, -MMD). The key without the headers names the list of the headers of the last compile with those inputs (<key>.headers).
const OBJ_CACHE_DIR: &str = "lift/out-app/obj-cache";

/// The compiler's version line (`clang --version`), read once per process.
fn compiler_version() -> Result<&'static str, String> {
    static VERSION: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    if let Some(version) = VERSION.get() {
        return Ok(version.as_str());
    }
    let out = Command::new("clang")
        .arg("--version")
        .output()
        .map_err(|e| format!("clang --version: {e}"))?;
    if !out.status.success() {
        return Err(format!("clang --version: {}", out.status));
    }
    Ok(VERSION
        .get_or_init(|| String::from_utf8_lossy(&out.stdout).into_owned())
        .as_str())
}

/// Injects the discovered wasm sysroot flags right after the compiler binary name (`clang` / `clang++`).
fn with_sysroot(argv: &[String]) -> Result<Vec<String>, String> {
    let sysroot = sysroot_dir()?;
    let mut out = Vec::with_capacity(argv.len() + 3);
    out.push(argv[0].clone());
    out.push(format!("--sysroot={}", sysroot.display()));
    out.push("-Xclang".into());
    out.push("-iwithsysroot/include/compat".into());
    out.extend_from_slice(&argv[1..]);
    Ok(out)
}

/// The SHA-256 digests of the files, in the order of `paths` (an unreadable file is an error).
fn sha256_files(paths: &[String]) -> Result<Vec<String>, String> {
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let out = Command::new("sha256sum")
        .arg("--")
        .args(paths)
        .output()
        .map_err(|e| format!("sha256sum: {e}"))?;
    if !out.status.success() {
        return Err(format!("sha256sum: {}", out.status));
    }
    let digests: Vec<String> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| line.get(..64).map(String::from))
        .collect();
    if digests.len() != paths.len() {
        return Err(format!(
            "sha256sum printed {} digests for {} files",
            digests.len(),
            paths.len()
        ));
    }
    Ok(digests)
}

/// The SHA-256 digest of a text (the text is piped to sha256sum).
fn sha256_text(text: &str) -> Result<String, String> {
    let mut child = Command::new("sha256sum")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|e| format!("sha256sum: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(text.as_bytes())
            .map_err(|e| format!("sha256sum: {e}"))?;
    }
    let out = child.wait_with_output().map_err(|e| format!("sha256sum: {e}"))?;
    if !out.status.success() {
        return Err(format!("sha256sum: {}", out.status));
    }
    String::from_utf8_lossy(&out.stdout)
        .get(..64)
        .map(String::from)
        .ok_or_else(|| "sha256sum printed no digest".to_string())
}

/// The key of a compile before its headers are known: the compiler, the arguments (with the contents of their @files) and the source's content.
fn compile_prekey(argv: &[String], src: &str) -> Result<String, String> {
    let mut text = format!("{}\n", compiler_version()?);
    for arg in argv {
        text.push_str(arg);
        text.push('\n');
        if let Some(file) = arg.strip_prefix('@') {
            text.push_str(&fs::read_to_string(file).map_err(|e| format!("{file}: {e}"))?);
            text.push('\n');
        }
    }
    text.push_str(&sha256_files(&[src.to_string()])?[0]);
    sha256_text(&text)
}

/// The key of a compile: its prekey and the contents of the headers it read.
fn compile_key(prekey: &str, headers: &[String]) -> Result<String, String> {
    let digests = sha256_files(headers)?;
    let mut text = format!("{prekey}\n");
    for (header, digest) in headers.iter().zip(&digests) {
        text.push_str(&format!("{digest} {header}\n"));
    }
    sha256_text(&text)
}

/// The files that the make dependency file of the object `obj` lists after its target (-MMD -MF), with the continuation lines joined. None when
/// the text has a form that this does not read (an escaped name, another target), so that the compile is not kept.
fn dep_headers(text: &str, obj: &str) -> Option<Vec<String>> {
    let joined = text.replace("\\\n", " ");
    let (target, rest) = joined.split_once(':')?;
    if target != obj || rest.contains('\\') {
        return None;
    }
    Some(rest.split_whitespace().map(String::from).collect())
}

fn is_obj_cache_artifact(name: &str) -> bool {
    name.ends_with(".o") || name.ends_with(".headers") || name.ends_with(".o.part") || name.ends_with(".d")
}

/// Removes unreferenced `.o`, `.headers`, `.o.part`, and `.d` files from `cache_dir` after all compile stages succeed.
fn prune_obj_cache(cache_dir: &Path, active: &BTreeSet<String>) -> usize {
    if active.is_empty() {
        return 0;
    }
    let Ok(entries) = fs::read_dir(cache_dir) else {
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
        if is_obj_cache_artifact(name) && !active.contains(name) && fs::remove_file(&path).is_ok() {
            pruned += 1;
        }
    }
    pruned
}

/// A compile step with its object kept under the key of its inputs. A hit copies the object and compiles nothing. A miss compiles (with -MMD -MF,
/// so that the headers it read are known), then keeps the object under the key of those headers. A compile whose headers cannot be read is not kept.
fn compile_cached(
    argv: &[String],
    src: &str,
    obj: &str,
    active: Option<&Mutex<BTreeSet<String>>>,
) -> Result<(), String> {
    let record_active = |prekey: &str, key: &str| {
        if let Some(set) = active {
            let mut guard = set.lock().unwrap_or_else(|p| p.into_inner());
            guard.insert(format!("{prekey}.headers"));
            guard.insert(format!("{key}.o"));
        }
    };
    let full_argv = with_sysroot(argv)?;
    let prekey = compile_prekey(&full_argv, src)?;
    let headers_file = format!("{OBJ_CACHE_DIR}/{prekey}.headers");
    if let Ok(text) = fs::read_to_string(&headers_file) {
        let headers: Vec<String> = text.lines().map(String::from).collect();
        if let Ok(key) = compile_key(&prekey, &headers) {
            let entry = format!("{OBJ_CACHE_DIR}/{key}.o");
            if Path::new(&entry).is_file() {
                fs::copy(&entry, obj).map_err(|e| format!("{entry} to {obj}: {e}"))?;
                record_active(&prekey, &key);
                println!("cache hit: {obj}");
                return Ok(());
            }
        }
    }
    fs::create_dir_all(OBJ_CACHE_DIR).map_err(|e| format!("{OBJ_CACHE_DIR}: {e}"))?;
    let dep_file = format!("{OBJ_CACHE_DIR}/{prekey}.d");
    let mut with_deps = full_argv;
    with_deps.extend(["-MMD".to_string(), "-MF".to_string(), dep_file.clone()]);
    exec(Command::new(&with_deps[0]).args(&with_deps[1..]), &with_deps[0])?;
    let deps_text = fs::read_to_string(&dep_file).unwrap_or_default();
    let _ = fs::remove_file(&dep_file);
    let Some(headers) = dep_headers(&deps_text, obj) else {
        return Ok(());
    };
    let Ok(key) = compile_key(&prekey, &headers) else {
        return Ok(());
    };
    let entry = format!("{OBJ_CACHE_DIR}/{key}.o");
    let part = format!("{entry}.part");
    fs::copy(obj, &part).map_err(|e| format!("{obj} to {part}: {e}"))?;
    fs::rename(&part, &entry).map_err(|e| format!("{part} to {entry}: {e}"))?;
    fs::write(&headers_file, headers.join("\n") + "\n").map_err(|e| format!("{headers_file}: {e}"))?;
    record_active(&prekey, &key);
    Ok(())
}

/// Builds the compact Rust x86-64 interpreter fallback `libss_interp.a` for wasm32-unknown-unknown.
fn build_interp() -> Result<(), String> {
    let mut cmd = Command::new("cargo");
    cmd.args([
        "build",
        "--release",
        "--locked",
        "--target",
        "wasm32-unknown-unknown",
        "--manifest-path",
        "lift/crates/ss-interp/Cargo.toml",
    ]);
    cmd.env(
        "RUSTFLAGS",
        "-C target-feature=+atomics,+bulk-memory,+mutable-globals,+simd128 -C panic=abort",
    );
    exec(&mut cmd, "cargo build ss-interp")
}

/// Probes whether `wasm-ld` accepts `--no-stack-first` (added in LLVM 21/22 when `--stack-first` became the default;
/// LLVM 20 already defaults to non-stack-first and rejects the flag).
fn wasm_ld_supports_no_stack_first(wasm_ld: &str) -> bool {
    Command::new(wasm_ld)
        .arg("--help")
        .output()
        .is_ok_and(|out| String::from_utf8_lossy(&out.stdout).contains("--no-stack-first"))
}

/// Bare wasm-ld link: strips `-Wl,` from `exports.rsp` into a response file, appends `libss_interp.a` and the
/// non-debug sysroot CRT/runtime archives, and invokes `wasm-ld` directly (zero `emcc`, zero JS glue).
fn link_wasm(argv: &[String], exports_rsp: &str) -> Result<(), String> {
    let sysroot = sysroot_dir()?;
    let lib_dir = sysroot.join("lib/wasm32-emscripten");
    let crtbegin = lib_dir.join("crtbegin-mt.o");
    if !crtbegin.is_file() {
        return Err(format!("missing sysroot crtbegin: {}", crtbegin.display()));
    }
    let raw_exports = fs::read_to_string(exports_rsp).map_err(|e| format!("{exports_rsp}: {e}"))?;
    let ld_exports: String = raw_exports
        .split_whitespace()
        .map(|tok| tok.strip_prefix("-Wl,").unwrap_or(tok))
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    let ld_exports_path = format!("{OUT_APP_DIR}/web/exports-ld.rsp");
    fs::write(&ld_exports_path, ld_exports).map_err(|e| format!("{ld_exports_path}: {e}"))?;

    let mut all = argv.to_vec();
    if wasm_ld_supports_no_stack_first(&all[0]) {
        all.push("--no-stack-first".into());
    }
    all.push("--no-check-features".into());
    all.push(format!("@{ld_exports_path}"));
    for sym in RUST_RT_FORCE_SYMS {
        all.push("-u".into());
        all.push(sym.into());
    }
    all.push(RUST_RT_LIB.into());
    all.push(INTERP_LIB.into());
    all.push(crtbegin.display().to_string());
    all.push(format!("-L{}", lib_dir.display()));
    all.extend(
        [
            "-lstubs",
            "-lc-mt",
            "-ldlmalloc-mt",
            "-lemcc-legacysjlj-mt",
            "-lclang_rt.builtins-mt",
        ]
        .into_iter()
        .map(String::from),
    );
    exec(Command::new(&all[0]).args(&all[1..]), &all[0])
}

fn copy_dlls() -> Result<(), String> {
    let mut srcs = Vec::new();
    for entry in fs::read_dir(format!("{OUT_APP_DIR}/gen/dll")).map_err(|e| format!("{OUT_APP_DIR}/gen/dll: {e}"))? {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().is_some_and(|ext| ext == "dll") {
            srcs.push(path);
        }
    }
    srcs.sort();
    srcs.push(PathBuf::from(format!(
        "{OUT_APP_DIR}/host/binaries/win64/FLEngine_x64.dll"
    )));
    for src in srcs {
        let name = src.file_name().ok_or("no file name")?;
        fs::copy(&src, Path::new(&format!("{OUT_APP_DIR}/dll")).join(name))
            .map_err(|e| format!("{}: {e}", src.display()))?;
    }
    Ok(())
}

fn run(step: &Step) -> Result<(), String> {
    run_with_cache(step, None)
}

fn run_with_cache(step: &Step, active_obj: Option<&Mutex<BTreeSet<String>>>) -> Result<(), String> {
    match step {
        Step::Mkdir(dirs) => {
            for dir in dirs {
                fs::create_dir_all(dir).map_err(|e| format!("mkdir {dir}: {e}"))?;
            }
            Ok(())
        }
        Step::Run(argv) => exec(Command::new(&argv[0]).args(&argv[1..]), &argv[0]),
        Step::Compile(argv, src, obj) => compile_cached(argv, src, obj, active_obj),
        Step::Link(argv, exports_rsp) => link_wasm(argv, exports_rsp),
        Step::BuildInterp => build_interp(),
        Step::RunLines(argv, file) => {
            let mut all = argv.clone();
            all.extend(lines(file)?);
            exec(Command::new(&all[0]).args(&all[1..]), &all[0])
        }
        Step::RunPack(argv) => {
            let mut all = argv.clone();
            all.extend(lines(&format!("{}/pack.args", plugins::OUT_DIR))?);
            exec(Command::new(&all[0]).args(&all[1..]), &all[0])
        }
        Step::RunStdin(argv, stdin_file) => {
            let file = fs::File::open(stdin_file).map_err(|e| format!("{stdin_file}: {e}"))?;
            exec(
                Command::new(&argv[0]).args(&argv[1..]).stdin(Stdio::from(file)),
                &argv[0],
            )
        }
        Step::RemoveFile(path) => match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("rm {path}: {error}")),
        },
        Step::RemoveDir(dir) => match fs::remove_dir_all(dir) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("rm -rf {dir}: {error}")),
        },
        Step::Fetch(url, tarball, sha) => {
            blend2d_fetch_with(url, tarball, sha, &mut curl_fetch, &mut std::thread::sleep)
        }
        Step::CheckSources(list_file) => check_blend2d_sources(list_file),
        Step::Generate(with_bases) => plugins::generate(*with_bases),
        Step::CopyDlls => copy_dlls(),
        Step::Copy(from, to) => {
            if let Some(dir) = Path::new(to).parent() {
                fs::create_dir_all(dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
            }
            fs::copy(from, to)
                .map(|_| ())
                .map_err(|e| format!("copy {from} to {to}: {e}"))
        }
        Step::WriteBuildStats => write_build_stats(),
        Step::PruneR2Assets => prune_stale_r2_assets(),
    }
}

fn run_parallel_with_cache(steps: &[Step], active_obj: Option<&Mutex<BTreeSet<String>>>) -> Result<(), String> {
    let next = AtomicUsize::new(0);
    let failed: Mutex<Option<String>> = Mutex::new(None);
    let workers = std::thread::available_parallelism().map_or(2, |n| n.get());
    std::thread::scope(|s| {
        for _ in 0..workers {
            s.spawn(|| loop {
                let index = next.fetch_add(1, Ordering::SeqCst);
                let Some(step) = steps.get(index) else { break };
                if let Err(message) = run_with_cache(step, active_obj) {
                    *failed.lock().unwrap_or_else(|p| p.into_inner()) = Some(message);
                    next.store(steps.len(), Ordering::SeqCst);
                    break;
                }
            });
        }
    });
    match failed.into_inner().unwrap_or_else(|p| p.into_inner()) {
        Some(message) => Err(message),
        None => Ok(()),
    }
}

/// Locates the LLVM/WebAssembly toolchain bin directory (`clang`, `clang++`, `llvm-ar`, `wasm-ld`, `wasm-opt`).
/// Checks PATH directly for `clang` + `wasm-ld` first; falls back to `<emcc dir>/../bin` for runners that only expose `emcc`.
fn toolchain_bin() -> Result<PathBuf, String> {
    let path = env::var("PATH").unwrap_or_default();
    if let Some(dir) = env::split_paths(&path).find(|dir| dir.join("clang").is_file() && dir.join("wasm-ld").is_file())
    {
        return Ok(fs::canonicalize(&dir).unwrap_or(dir));
    }
    let emcc_dir = env::split_paths(&path)
        .find(|dir| dir.join("emcc").is_file())
        .ok_or("clang/wasm-ld (or emcc) is not on PATH")?;
    let bin = emcc_dir.join("../bin");
    if bin.join("clang").is_file() && bin.join("wasm-ld").is_file() {
        Ok(fs::canonicalize(&bin).unwrap_or(bin))
    } else {
        Err(format!("clang/wasm-ld not found in {}", bin.display()))
    }
}

/// Derives the wasm32 sysroot from the discovered LLVM toolchain bin directory (no extra env vars).
fn sysroot_dir() -> Result<&'static Path, String> {
    static SYSROOT: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    if let Some(dir) = SYSROOT.get() {
        return Ok(dir.as_path());
    }
    let bin = toolchain_bin()?;
    let mut roots = vec![bin.clone()];
    if let Ok(real_clang) = fs::canonicalize(bin.join("clang")) {
        if let Some(parent) = real_clang.parent() {
            let p = parent.to_path_buf();
            if p != bin {
                roots.push(p);
            }
        }
    }
    for root in &roots {
        for rel in ["../emscripten/cache/sysroot", "../share/wasi-sysroot"] {
            let cand = root.join(rel);
            if cand.join("include").is_dir() && cand.join("lib").is_dir() {
                let resolved = fs::canonicalize(&cand).unwrap_or(cand);
                return Ok(SYSROOT.get_or_init(|| resolved).as_path());
            }
        }
    }
    Err(format!("wasm sysroot not found relative to {}", bin.display()))
}

#[cfg(test)]
/// The stages and steps of the engine build in run order, as text (one stage line, then its steps), for the plugins with these keys.
fn engine_plan_lines(bin: &str, keys: &[String]) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for stage in plan_with(bin, keys)? {
        let par = if stage.parallel { ", parallel" } else { "" };
        out.push(format!("stage {}: {} step(s){par}", stage.name, stage.steps.len()));
        out.extend(stage.steps.iter().map(|step| format!("  {}", step.show())));
    }
    Ok(out)
}

/// Issue #1568 (a): the CPU time of this process and of its children it has waited for, in clock ticks (utime, stime, cutime, cstime of /proc/self/stat).
fn cpu_ticks() -> Result<u64, String> {
    let text = fs::read_to_string("/proc/self/stat").map_err(|e| format!("/proc/self/stat: {e}"))?;
    let rest = text.rsplit_once(')').ok_or("/proc/self/stat has no command name")?.1;
    let mut sum = 0;
    for field in rest.split_whitespace().skip(11).take(4) {
        sum += field.parse::<u64>().map_err(|e| format!("/proc/self/stat: {e}"))?;
    }
    Ok(sum)
}

/// The clock ticks per second (`getconf CLK_TCK`).
fn clock_ticks_per_second() -> Result<f64, String> {
    let out = Command::new("getconf")
        .arg("CLK_TCK")
        .output()
        .map_err(|e| format!("getconf: {e}"))?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    text.parse::<f64>()
        .map_err(|e| format!("getconf CLK_TCK printed {text:?}: {e}"))
}

fn engine() -> Result<(), String> {
    let bin = env::current_exe().map_err(|e| e.to_string())?;
    let bin = bin.parent().ok_or("no directory for the binary")?.display().to_string();
    let toolchain = toolchain_bin()?;
    let path = env::var("PATH").unwrap_or_default();
    env::set_var("PATH", format!("{}:{path}", toolchain.display()));
    let _ = sysroot_dir()?;
    let total_started = std::time::Instant::now();
    let ticks = clock_ticks_per_second()?;
    let cpus = std::thread::available_parallelism().map_or(1, |n| n.get()) as f64;
    let mut table: Vec<(String, f64, f64)> = Vec::new();
    let active_obj_cache: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());
    for stage in plan(&bin)? {
        let par = if stage.parallel { ", parallel" } else { "" };
        println!("stage {}: {} step(s){par}", stage.name, stage.steps.len());
        let started = std::time::Instant::now();
        let cpu_before = cpu_ticks()?;
        if stage.parallel {
            run_parallel_with_cache(&stage.steps, Some(&active_obj_cache))?;
        } else {
            for step in &stage.steps {
                run_with_cache(step, Some(&active_obj_cache))?;
            }
        }
        let secs = started.elapsed().as_secs_f64();
        let cpu_pct = (cpu_ticks()? - cpu_before) as f64 / ticks / (secs * cpus) * 100.0;
        println!("stage {} took {secs:.1} s, cpu {cpu_pct:.1} %", stage.name);
        table.push((stage.name, secs, cpu_pct));
    }
    let active_obj = active_obj_cache.into_inner().unwrap_or_else(|p| p.into_inner());
    let pruned = prune_obj_cache(Path::new(OBJ_CACHE_DIR), &active_obj);
    if pruned > 0 {
        println!("obj-cache: pruned {pruned} stale file(s) (kept {})", active_obj.len());
    }
    eprintln!("stage table (cpu % = CPU time / (wall time x {cpus} cpus)):");
    for (name, secs, cpu_pct) in &table {
        eprintln!("{name:<72} {secs:>9.1} s {cpu_pct:>7.1} %");
    }
    eprintln!("engine total took {:.1} s", total_started.elapsed().as_secs_f64());
    Ok(())
}

fn sha256_hex(path: &str) -> Result<String, String> {
    let out = Command::new("sha256sum")
        .arg(path)
        .output()
        .map_err(|e| format!("sha256sum: {e}"))?;
    if !out.status.success() {
        return Err(format!("sha256sum {path}: {}", out.status));
    }
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    text.get(..64)
        .map(String::from)
        .ok_or_else(|| format!("sha256sum {path}: no digest"))
}

#[cfg(test)]
/// One stage line, then the steps of the stage (the text that `plan` tests compare).
fn stage_lines(name: &str, steps: &[Step]) -> Vec<String> {
    let mut out = vec![format!("stage {name}: {} step(s)", steps.len())];
    out.extend(steps.iter().map(|step| format!("  {}", step.show())));
    out
}

/// The lazy install tree of the verified expanded installer tree (decision 0314). It is packed first: the seed list names its index (the `@lazy:` row).
fn vfs_tree_step() -> Step {
    Step::Run(vec![
        "node".into(),
        "app/scripts/pack-lazy-tree.mjs".into(),
        "--src".into(),
        VFS_TREE_SRC.into(),
        "--out".into(),
        VFS_TREE_OUT.into(),
    ])
}

fn seed_step() -> Step {
    Step::RunLines(
        vec![
            "node".into(),
            "app/scripts/pack-seed.mjs".into(),
            "--lazy-tree".into(),
            VFS_TREE_OUT.into(),
        ],
        format!("{}/seed.args", plugins::OUT_DIR),
    )
}

/// The pack step for the engine with the sha256 `sha` (its first 12 digits name the version). Its lazy files are the lines of pack.args,
/// read when the step runs (the offline page is one of them when it is there).
fn pack_step_for(sha: &str) -> Step {
    Step::RunPack(vec![
        "node".into(),
        "app/scripts/pack-assets.mjs".into(),
        "--version".into(),
        sha[..12].into(),
        "--lazy-tree".into(),
        VFS_TREE_OUT.into(),
    ])
}

/// The completeness check of the bundle (L-127, decision 0314): every installer file is delivered by the tree, the seed pack, the DLL pack or a lazy file,
/// with 0 undelivered files and 0 undelivered bytes. Fail-closed: the bundle fails when it does not hold (tools/verify-fl-completeness.mjs exits 1).
fn verify_bundle_step() -> Step {
    Step::Run(vec![
        "node".into(),
        "tools/verify-fl-completeness.mjs".into(),
        "--bundle".into(),
        "lift/out-app/bundle".into(),
    ])
}

#[cfg(test)]
fn bundle_plan_steps(sha: &str) -> Vec<Step> {
    vec![
        vfs_tree_step(),
        seed_step(),
        pack_step_for(sha),
        Step::WriteBuildStats,
        verify_bundle_step(),
    ]
}

/// Counts `(aot_functions, total_functions)` across every `n-*.tsv` report written by `ss-wasmgen` in `dir`.
fn aot_counts_from_dir(dir: &Path) -> Result<(u64, u64), String> {
    let mut files = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))? {
        let path = entry.map_err(|e| e.to_string())?.path();
        if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
            if name.starts_with("n-") && name.ends_with(".tsv") && path.is_file() {
                files.push(path);
            }
        }
    }
    files.sort();
    if files.is_empty() {
        return Err(format!("{}: no n-*.tsv reports found", dir.display()));
    }
    let mut aot = 0u64;
    let mut total = 0u64;
    for path in files {
        let text = fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        for line in text.lines().skip(1) {
            if line.is_empty() {
                continue;
            }
            total += 1;
            if line.split('\t').nth(7) == Some("ok") {
                aot += 1;
            }
        }
    }
    if total == 0 {
        return Err(format!("{}: n-*.tsv reports contained 0 functions", dir.display()));
    }
    Ok((aot, total))
}

/// Extracts an unsigned integer property `field` directly inside the JSON object named `section`.
fn extract_manifest_section_u64(json: &str, section: &str, field: &str) -> Result<u64, String> {
    let bytes = json.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'"' {
            i += 1;
            continue;
        }
        let (key, next) = parse_json_string(bytes, i + 1)?;
        i = next;
        let mut j = i;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if j >= bytes.len() || bytes[j] != b':' {
            continue;
        }
        j += 1;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if key != section || j >= bytes.len() || bytes[j] != b'{' {
            continue;
        }
        let mut depth = 1usize;
        let mut k = j + 1;
        while k < bytes.len() && depth > 0 {
            match bytes[k] {
                b'{' => {
                    depth += 1;
                    k += 1;
                }
                b'}' => {
                    depth -= 1;
                    k += 1;
                }
                b'"' => {
                    let (prop, after_prop) = parse_json_string(bytes, k + 1)?;
                    k = after_prop;
                    if depth != 1 {
                        continue;
                    }
                    let mut p = k;
                    while p < bytes.len() && bytes[p].is_ascii_whitespace() {
                        p += 1;
                    }
                    if p >= bytes.len() || bytes[p] != b':' {
                        continue;
                    }
                    p += 1;
                    while p < bytes.len() && bytes[p].is_ascii_whitespace() {
                        p += 1;
                    }
                    if prop == field {
                        let start = p;
                        while p < bytes.len() && bytes[p].is_ascii_digit() {
                            p += 1;
                        }
                        if p > start {
                            let num = std::str::from_utf8(&bytes[start..p])
                                .map_err(|_| format!("invalid UTF-8 for {section}.{field}"))?;
                            return num
                                .parse::<u64>()
                                .map_err(|e| format!("invalid {section}.{field} value {num:?}: {e}"));
                        }
                    }
                }
                _ => k += 1,
            }
        }
        i = k;
    }
    Err(format!("manifest.json missing numeric field {section}.{field}"))
}

/// Formats `build-stats.json` from the `ss-wasmgen` AOT directory and the packed `manifest.json`.
fn build_stats_json(hyb_dir: &Path, manifest_json: &str) -> Result<String, String> {
    let (aot_functions, total_functions) = aot_counts_from_dir(hyb_dir)?;
    let aot_coverage_pct = if total_functions > 0 {
        (aot_functions as f64) * 100.0 / (total_functions as f64)
    } else {
        0.0
    };
    let wasm_raw_bytes = extract_manifest_section_u64(manifest_json, "wasm", "size")?;
    let wasm_br_bytes = extract_manifest_section_u64(manifest_json, "wasm", "encodedSize")?;
    let seed_br_bytes = extract_manifest_section_u64(manifest_json, "seedPack", "encodedSize")?;
    let dll_br_bytes = extract_manifest_section_u64(manifest_json, "dllPack", "encodedSize")?;
    let boot_transfer_br_bytes = wasm_br_bytes + seed_br_bytes + dll_br_bytes;
    Ok(format!(
        "{{\n  \"aotFunctions\": {aot_functions},\n  \"totalFunctions\": {total_functions},\n  \"aotCoveragePct\": {aot_coverage_pct:.2},\n  \"wasmRawBytes\": {wasm_raw_bytes},\n  \"wasmBrBytes\": {wasm_br_bytes},\n  \"seedBrBytes\": {seed_br_bytes},\n  \"bootTransferBrBytes\": {boot_transfer_br_bytes}\n}}\n"
    ))
}

fn write_build_stats() -> Result<(), String> {
    let hyb_dir = PathBuf::from(format!("{OUT_APP_DIR}/hyb/dir"));
    let manifest_file = format!("{OUT_APP_DIR}/bundle/raw/ss-Oz/manifest.json");
    let stats_file = format!("{OUT_APP_DIR}/bundle/raw/ss-Oz/build-stats.json");
    let manifest_json = fs::read_to_string(&manifest_file).map_err(|e| format!("{manifest_file}: {e}"))?;
    let stats_json = build_stats_json(&hyb_dir, &manifest_json)?;
    fs::write(&stats_file, stats_json).map_err(|e| format!("{stats_file}: {e}"))
}

/// The bundle.
fn bundle() -> Result<(), String> {
    run(&vfs_tree_step())?;
    run(&seed_step())?;
    let sha = sha256_hex(&format!("{OUT_APP_DIR}/web/engine.wasm"))?;
    run(&pack_step_for(&sha))?;
    run(&Step::WriteBuildStats)?;
    run(&verify_bundle_step())
}

/// The external plugins' installers (EXTERNAL_INSTALLERS, in the order of ci/artifacts.lock), the input of build.sh of the wasms.
fn external_keys() -> Result<Vec<String>, String> {
    let text = fs::read_to_string("ci/artifacts.lock").map_err(|e| format!("ci/artifacts.lock: {e}"))?;
    let rows = text.lines().filter(|l| !l.starts_with('#') && !l.is_empty());
    Ok(rows
        .filter_map(|l| l.split('\t').next())
        .filter(|k| EXTERNAL_INSTALLERS.lines().any(|installer| installer == *k))
        .map(String::from)
        .collect())
}

/// The installers into lift/out-app/external, then the check of them against ci/artifacts.lock (the check of build.sh reads all of them).
fn external_steps() -> Result<Vec<Step>, String> {
    let dir = format!("{OUT_APP_DIR}/external");
    let mut steps = vec![Step::Mkdir(vec![dir.clone()])];
    for key in external_keys()? {
        let name = key.rsplit('/').next().unwrap_or(&key).to_string();
        steps.push(aws_step(&[
            "s3",
            "cp",
            &format!("{ARTIFACT_BUCKET}{key}"),
            &format!("{dir}/{name}"),
        ]));
    }
    steps.push(Step::Run(vec![
        "node".into(),
        "tools/external-inputs/check.mjs".into(),
        dir,
    ]));
    Ok(steps)
}

/// Takes the installers into lift/out-app/external, unless they are all there and match ci/artifacts.lock (external_in is true): then
/// nothing is taken from R2, so the check needs no credentials. Otherwise (none, some, a mismatch, or a check that cannot run) they are
/// taken and checked.
fn external() -> Result<(), String> {
    let dir = format!("{OUT_APP_DIR}/external");
    if let Ok(true) = external_in(&dir, &external_names()?) {
        return Ok(());
    }
    for step in &external_steps()? {
        run(step)?;
    }
    Ok(())
}

/// The file names of the external plugins' installers (the names that `external` gives them in lift/out-app/external).
fn external_names() -> Result<Vec<String>, String> {
    Ok(external_keys()?
        .iter()
        .map(|key| key.rsplit('/').next().unwrap_or(key).to_string())
        .collect())
}

/// Whether the installers `names` are in `dir`. None of them: false. Some of them, or a
/// file that does not match ci/artifacts.lock: an error (the same check as `external`'s).
fn external_in(dir: &str, names: &[String]) -> Result<bool, String> {
    if !names.iter().any(|name| Path::new(dir).join(name).is_file()) {
        return Ok(false);
    }
    run(&Step::Run(vec![
        "node".into(),
        "tools/external-inputs/check.mjs".into(),
        dir.into(),
    ]))?;
    Ok(true)
}

fn aws_step(args: &[&str]) -> Step {
    let mut argv = vec!["aws".to_string()];
    argv.extend(args.iter().map(|arg| arg.to_string()));
    Step::Run(argv)
}

/// The `aws s3 sync` calls that upload the bundle: the Brotli files, then the raw files, then the identity chunk objects of the lazy install
/// tree (`<prefix><sha256>.chk`, content-addressed, so immutable: the raw files are no-cache, the chunks are kept out of that sync). The chunks sit in the
/// same key-prefix directories as the other bundle files (br/<prefix>/, raw/<prefix>/): the boot gate stages a bundle's subdirectories recursively (tools/boot-check/stage-assets.mjs).
fn upload_sync_steps() -> Vec<Step> {
    let br_dir = format!("{OUT_APP_DIR}/bundle/br");
    let raw_dir = format!("{OUT_APP_DIR}/bundle/raw");
    vec![
        aws_step(&[
            "s3",
            "sync",
            &br_dir,
            R2_BUCKET,
            "--content-encoding",
            "br",
            "--cache-control",
            "max-age=31536000, immutable",
        ]),
        aws_step(&[
            "s3",
            "sync",
            &raw_dir,
            R2_BUCKET,
            "--cache-control",
            "no-cache",
            "--exclude",
            "*.chk",
        ]),
        aws_step(&[
            "s3",
            "sync",
            &raw_dir,
            R2_BUCKET,
            "--exclude",
            "*",
            "--include",
            "*.chk",
            "--cache-control",
            "max-age=31536000, immutable",
        ]),
    ]
}

/// The copy that makes the new bundle live. It comes after the bundle's files in upload(), so the manifest never names
/// a file that is not there yet.
fn upload_manifest_step() -> Step {
    let manifest_file = format!("{OUT_APP_DIR}/bundle/raw/ss-Oz/manifest.json");
    let manifest_key = format!("{R2_BUCKET}manifest.json");
    aws_step(&[
        "s3",
        "cp",
        &manifest_file,
        &manifest_key,
        "--cache-control",
        "no-cache",
        "--content-type",
        "application/json",
    ])
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Decodes `%XX` URL percent-encoding into UTF-8 (matching `decodeURIComponent` in `app/worker/index.ts`,
/// e.g. `%23` -> `#` and `%20` -> space for audio assets).
fn percent_decode(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let (Some(&h), Some(&l)) = (bytes.get(i + 1), bytes.get(i + 2)) else {
                return Err(format!("truncated percent-escape in {input:?}"));
            };
            let (Some(hi), Some(lo)) = (hex_val(h), hex_val(l)) else {
                return Err(format!("invalid percent-escape in {input:?}"));
            };
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|e| format!("invalid UTF-8 after percent-decoding {input:?}: {e}"))
}

/// Parses one JSON string literal starting after the opening `"` and returns `(decoded, next_byte_index)`.
fn parse_json_string(bytes: &[u8], mut i: usize) -> Result<(String, usize), String> {
    let mut out = String::new();
    while i < bytes.len() {
        match bytes[i] {
            b'"' => return Ok((out, i + 1)),
            b'\\' => {
                i += 1;
                let Some(&esc) = bytes.get(i) else {
                    return Err("unterminated escape in JSON string".into());
                };
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let Some(hex) = bytes.get(i + 1..i + 5) else {
                            return Err("truncated \\uXXXX escape in JSON string".into());
                        };
                        let s = std::str::from_utf8(hex).map_err(|_| "invalid \\uXXXX bytes".to_string())?;
                        let code =
                            u16::from_str_radix(s, 16).map_err(|_| format!("invalid \\u{s} escape in JSON string"))?;
                        if let Some(ch) = char::from_u32(u32::from(code)) {
                            out.push(ch);
                        }
                        i += 4;
                    }
                    other => return Err(format!("unsupported JSON escape \\{}", other as char)),
                }
                i += 1;
            }
            _ => {
                let rest = std::str::from_utf8(&bytes[i..]).map_err(|e| format!("invalid UTF-8 in JSON: {e}"))?;
                let ch = rest.chars().next().ok_or("empty UTF-8 slice")?;
                out.push(ch);
                i += ch.len_utf8();
            }
        }
    }
    Err("unterminated JSON string".into())
}

/// Extracts all string values for object property `field` (e.g. `"url"` or `"Key"`) from a JSON document.
fn extract_json_string_field(json: &str, field: &str) -> Result<Vec<String>, String> {
    let bytes = json.as_bytes();
    let mut values = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'"' {
            i += 1;
            continue;
        }
        let (key, next) = parse_json_string(bytes, i + 1)?;
        i = next;
        let mut j = i;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if j < bytes.len() && bytes[j] == b':' {
            j += 1;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if key == field && j < bytes.len() && bytes[j] == b'"' {
                let (val, after_val) = parse_json_string(bytes, j + 1)?;
                values.push(val);
                i = after_val;
            }
        }
    }
    Ok(values)
}

/// Encodes a string as a JSON string literal (for `aws s3api delete-objects --delete` payloads).
fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// The chunk objects (`<sha256>.chk`) that a lazy install tree's index names (FLVFSIX1 v1, decision 0314), read from the stream table of the index.
/// The index is the list: the chunk objects are not named one by one in the manifest.
fn vfs_index_chunk_hashes(index: &[u8]) -> Result<Vec<String>, String> {
    fn take<'a>(index: &'a [u8], at: &mut usize, n: usize) -> Result<&'a [u8], String> {
        let end = at
            .checked_add(n)
            .filter(|&end| end <= index.len())
            .ok_or("vfs index: cut short")?;
        let bytes = &index[*at..end];
        *at = end;
        Ok(bytes)
    }
    fn varint(index: &[u8], at: &mut usize) -> Result<u64, String> {
        let mut v = 0u64;
        for shift in (0..56).step_by(7) {
            let b = take(index, at, 1)?[0];
            v |= u64::from(b & 0x7f) << shift;
            if b & 0x80 == 0 {
                return Ok(v);
            }
        }
        Err("vfs index: a number is longer than 8 bytes of 7 bits".into())
    }
    if index.get(..8) != Some(&b"FLVFSIX1"[..]) {
        return Err("vfs index: it does not start with FLVFSIX1".into());
    }
    let mut at = 8;
    take(index, &mut at, 4 + 4 + 4 + 8)?;
    let streams = varint(index, &mut at)?;
    let dirs = varint(index, &mut at)?;
    let files = varint(index, &mut at)?;
    if !(1..=16).contains(&streams) || dirs + files > 65_536 {
        return Err(format!(
            "vfs index: {streams} streams and {} entries are outside the reader's limits",
            dirs + files
        ));
    }
    let mount_len = varint(index, &mut at)? as usize;
    take(index, &mut at, mount_len)?;
    let mut hashes = Vec::new();
    for _ in 0..streams {
        let name_len = varint(index, &mut at)? as usize;
        take(index, &mut at, name_len)?;
        take(index, &mut at, 1)?;
        varint(index, &mut at)?;
        let chunks = varint(index, &mut at)? as usize;
        varint(index, &mut at)?;
        for hash in take(
            index,
            &mut at,
            chunks.checked_mul(32).ok_or("vfs index: chunk count overflows")?,
        )?
        .chunks(32)
        {
            hashes.push(hash.iter().map(|b| format!("{b:02x}")).collect());
        }
    }
    Ok(hashes)
}

/// Builds the exact R2 object key allowlist from a bundle `manifest.json` (plus both manifest keys and build-stats). `vfs_index` is the index of the
/// bundle's lazy install tree (the file VFS_INDEX_FILE): when the manifest names `vfsTree`, every chunk object the index names is kept too (L-103).
fn manifest_r2_allowlist(manifest_json: &str, vfs_index: &[u8]) -> Result<BTreeSet<String>, String> {
    let mut keep = BTreeSet::new();
    keep.insert("manifest.json".to_string());
    keep.insert("ss-Oz/manifest.json".to_string());
    keep.insert("ss-Oz/build-stats.json".to_string());
    for raw_url in extract_json_string_field(manifest_json, "url")? {
        let rel = raw_url
            .strip_prefix("/assets/")
            .or_else(|| raw_url.strip_prefix('/'))
            .unwrap_or(&raw_url);
        let decoded = percent_decode(rel)?;
        if !decoded.is_empty() {
            keep.insert(decoded);
        }
    }
    let prefixes = extract_json_string_field(manifest_json, "chunkPrefix")?;
    let [prefix] = prefixes.as_slice() else {
        return Err(format!(
            "the manifest names {} vfsTree.chunkPrefix (exactly one is required)",
            prefixes.len()
        ));
    };
    let rel = prefix
        .strip_prefix("/assets/")
        .or_else(|| prefix.strip_prefix('/'))
        .unwrap_or(prefix);
    let rel = percent_decode(rel)?;
    if !rel.ends_with('/') {
        return Err(format!("vfsTree.chunkPrefix {prefix:?} does not end with /"));
    }
    keep.insert(format!("{rel}vfs-index.bin"));
    for hash in vfs_index_chunk_hashes(vfs_index)? {
        keep.insert(format!("{rel}{hash}.chk"));
    }
    if keep.len() < 5 {
        return Err(format!(
            "refusing to prune {R2_BUCKET}: manifest allowlist has only {} keys (expected >=5)",
            keep.len()
        ));
    }
    Ok(keep)
}

fn stale_r2_keys(remote: &[String], keep: &BTreeSet<String>) -> Vec<String> {
    remote.iter().filter(|k| !keep.contains(*k)).cloned().collect()
}

fn list_r2_bucket_keys(bucket: &str) -> Result<Vec<String>, String> {
    let mut all = Vec::new();
    let mut token: Option<String> = None;
    loop {
        let mut cmd = Command::new("aws");
        cmd.args(["s3api", "list-objects-v2", "--bucket", bucket, "--output", "json"]);
        if let Some(tok) = &token {
            cmd.args(["--continuation-token", tok]);
        }
        let out = cmd.output().map_err(|e| format!("aws s3api list-objects-v2: {e}"))?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            return Err(format!("aws s3api list-objects-v2: {} ({})", out.status, stderr.trim()));
        }
        let text = String::from_utf8_lossy(&out.stdout);
        all.extend(extract_json_string_field(&text, "Key")?);
        token = extract_json_string_field(&text, "NextContinuationToken")?
            .into_iter()
            .next();
        if token.is_none() {
            break;
        }
    }
    Ok(all)
}

fn delete_r2_keys(bucket: &str, keys: &[String]) -> Result<(), String> {
    for chunk in keys.chunks(1000) {
        let mut payload = String::from("{\"Objects\":[");
        for (idx, key) in chunk.iter().enumerate() {
            if idx > 0 {
                payload.push(',');
            }
            payload.push_str("{\"Key\":");
            payload.push_str(&json_escape(key));
            payload.push('}');
        }
        payload.push_str("],\"Quiet\":true}");
        exec(
            Command::new("aws").args(["s3api", "delete-objects", "--bucket", bucket, "--delete", &payload]),
            "aws s3api delete-objects",
        )?;
    }
    Ok(())
}

/// Removes every object in `signature-studio-assets` not referenced by the newly uploaded `manifest.json` (L-103).
fn prune_stale_r2_assets() -> Result<(), String> {
    let manifest_file = format!("{OUT_APP_DIR}/bundle/raw/ss-Oz/manifest.json");
    let text = fs::read_to_string(&manifest_file).map_err(|e| format!("{manifest_file}: {e}"))?;
    let vfs_index = fs::read(VFS_INDEX_FILE).map_err(|e| format!("{VFS_INDEX_FILE}: {e}"))?;
    let keep = manifest_r2_allowlist(&text, &vfs_index)?;
    let remote = list_r2_bucket_keys(R2_BUCKET_NAME)?;
    let stale = stale_r2_keys(&remote, &keep);
    if stale.is_empty() {
        eprintln!("ss-build: prune {R2_BUCKET}: 0 stale objects (kept {})", keep.len());
        return Ok(());
    }
    eprintln!(
        "ss-build: prune {R2_BUCKET}: deleting {} stale object(s), keeping {}",
        stale.len(),
        keep.len()
    );
    delete_r2_keys(R2_BUCKET_NAME, &stale)
}

/// The steps of upload(): the sync calls and the manifest copy, then the prune unless `prune` is false (`--no-prune`).
fn upload_steps(prune: bool) -> Vec<Step> {
    let mut steps = upload_sync_steps();
    steps.push(upload_manifest_step());
    if prune {
        steps.push(Step::PruneR2Assets);
    }
    steps
}

/// The maintenance command that `upload` or `prune` selects from the arguments (the program name skipped).
#[derive(Debug, PartialEq)]
enum Maintenance {
    Upload { prune: bool },
    Prune,
}

/// None for any other arguments, which `main` reports as usage.
fn maintenance_command(args: &[String]) -> Option<Maintenance> {
    let words: Vec<&str> = args.iter().map(String::as_str).collect();
    match words.as_slice() {
        ["upload"] => Some(Maintenance::Upload { prune: true }),
        ["upload", "--no-prune"] => Some(Maintenance::Upload { prune: false }),
        ["prune"] => Some(Maintenance::Prune),
        _ => None,
    }
}

fn upload(prune: bool) -> Result<(), String> {
    for step in &upload_steps(prune) {
        run(step)?;
    }
    Ok(())
}

fn endpoint() -> Result<(), String> {
    let text = fs::read_to_string("app/wrangler.jsonc").map_err(|e| format!("app/wrangler.jsonc: {e}"))?;
    let line = text
        .lines()
        .find(|l| l.contains("\"account_id\""))
        .ok_or("app/wrangler.jsonc has no account_id")?;
    let account = line.split('"').nth(3).ok_or("account_id has no value")?;
    let url = format!("https://{account}.r2.cloudflarestorage.com");
    let path = env::var("GITHUB_ENV").map_err(|_| "GITHUB_ENV is not set (this runs in GitHub Actions)".to_string())?;
    let mut env_file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("{path}: {e}"))?;
    writeln!(env_file, "AWS_ENDPOINT_URL={url}")
        .and_then(|_| writeln!(env_file, "RUNS_ON_S3_BUCKET_ENDPOINT={url}"))
        .map_err(|e| format!("{path}: {e}"))
}

/// The completion manifest of the FL extraction (`SHA-256  relative path` per file, extract-installer.mjs --manifest). It is in the host folder,
/// so the cache of that folder keeps it with the files. It is written only when the extraction succeeds.
const EXTRACT_MANIFEST: &str = "lift/out-app/host/extract-manifest.sha256";

/// Where the FL files come from: the installer (there is no manifest) or the host folder, whose files all match the manifest.
#[derive(Clone, Copy, Debug, PartialEq)]
enum FlSource {
    Installer,
    Extracted,
}

/// The steps of the extract stage in run order: the VST3 modules of the external installers (`external_modules`, Issue #1838), then those of the
/// additional groups (`groups`, Issue #1866), then the FL installer's extraction, which reads the modules from plugins::EXTERNAL_MODULES_DIR.
/// The installer is taken and extracted only for FlSource::Installer.
fn extract_steps(external_modules: bool, groups: &[&str], source: FlSource) -> Vec<Step> {
    let host = format!("{OUT_APP_DIR}/host");
    let installer = format!("{OUT_APP_DIR}/in.exe");
    let mut steps = Vec::new();
    if external_modules {
        steps.push(external_modules_step());
    }
    steps.extend(groups.iter().map(|group| extra_modules_step(group)));
    if source == FlSource::Installer {
        steps.extend([
            Step::Mkdir(vec![host.clone()]),
            aws_step(&["s3", "cp", INSTALLER, &installer]),
            Step::Run(vec![
                "node".into(),
                "app/scripts/extract-installer.mjs".into(),
                installer,
                host,
                "--dlls".into(),
                format!("{}/extract-dlls.tsv", plugins::OUT_DIR),
                "--seed".into(),
                format!("{}/vfs-seed-extract.tsv", plugins::OUT_DIR),
                "--external".into(),
                plugins::EXTERNAL_MODULES_DIR.into(),
                "--manifest".into(),
                EXTRACT_MANIFEST.into(),
            ]),
        ]);
    }
    steps
}

/// The VST3 modules of the external installers into plugins::EXTERNAL_MODULES_DIR, which extract_steps reads the external rows' files from. The
/// installers are read from lift/out-app/external (`external`, Issue #1838).
fn external_modules_step() -> Step {
    Step::Run(vec![
        "node".into(),
        "tools/external-inputs/extract.mjs".into(),
        format!("{OUT_APP_DIR}/external"),
        plugins::EXTERNAL_MODULES_DIR.into(),
    ])
}

/// The groups of the additional installers (ci/external-extra.tsv) whose VST3 modules are taken out into plugins::EXTERNAL_MODULES_DIR (Issue #1866, #1869).
/// A group is taken only when its folder is here: the folder is restored only for the work that asks for it (L-123). All five groups of ci/external-extra.tsv (Issue #2240).
const EXTRA_GROUPS: [&str; 5] = ["massive-xl", "small", "kilohearts", "bundles", "softube"];

/// The VST3 modules of one group of the additional installers into plugins::EXTERNAL_MODULES_DIR (tools/external-inputs/extract.mjs --extra). The
/// installers are read from lift/out-app/external-extra/<group> (restored by the workflow).
fn extra_modules_step(group: &str) -> Step {
    Step::Run(vec![
        "node".into(),
        "tools/external-inputs/extract.mjs".into(),
        "--extra".into(),
        group.into(),
        plugins::EXTERNAL_MODULES_DIR.into(),
    ])
}

/// The extraction. A plugin row that names an external module needs its installer (the extract stage runs before `external` in the
/// harness, so the installers are made ready here, fail-closed), then its module is taken out before the FL installer's extraction.
/// The modules of the restored additional groups (EXTRA_GROUPS) are taken out too (Issue #1866). From the host folder (FlSource::Extracted) the
/// external modules are then placed in it, since the FL installer's extraction that places them is not run (place_external_modules).
fn extract() -> Result<(), String> {
    plugins::generate(false)?;
    let source = fl_source(&format!("{OUT_APP_DIR}/host"), EXTRACT_MANIFEST)?;
    let external_modules = plugins::has_external()?;
    if external_modules {
        external()?;
    }
    let groups: Vec<&str> = EXTRA_GROUPS
        .into_iter()
        .filter(|group| Path::new(&format!("{OUT_APP_DIR}/external-extra/{group}")).is_dir())
        .collect();
    for step in &extract_steps(external_modules, &groups, source) {
        run(step)?;
    }
    if external_modules && source == FlSource::Extracted {
        place_external_modules(
            &plugins::read_plugins()?,
            plugins::EXTERNAL_MODULES_DIR,
            &format!("{OUT_APP_DIR}/host"),
        )?;
    }
    Ok(())
}

/// The external modules of the rows `dlls` (Issue #1838, #2814) into the host tree `host`, each at its host file (Dll::host_file), for the
/// extraction that the host folder replaces (FlSource::Extracted). A module is the file of its name (any depth, any case) under `modules` whose
/// size and SHA-256 are the row's, as extract-installer.mjs takes it. Every module is found before any is placed: a row without its file is an
/// error, and nothing is placed. The file is written as `<host file>.part` and renamed. EXTRACT_MANIFEST is not written here.
fn place_external_modules(dlls: &[plugins::Dll], modules: &str, host: &str) -> Result<(), String> {
    let mut placed = Vec::new();
    for d in dlls.iter().filter(|d| d.is_external()) {
        let mut sized = Vec::new();
        for name in d.extracted_names() {
            for path in files_named(Path::new(modules), &name)? {
                if fs::metadata(&path)
                    .map_err(|e| format!("{}: {e}", path.display()))?
                    .len()
                    == d.size
                {
                    sized.push(path.display().to_string());
                }
            }
        }
        let digests = sha256_files(&sized)?;
        let Some(i) = digests.iter().position(|got| *got == d.sha256) else {
            return Err(format!(
                "{modules}: no file named {} has {} bytes and SHA-256 {} (the plugin row of {})",
                d.installer_name(),
                d.size,
                d.sha256,
                d.key
            ));
        };
        placed.push((sized[i].clone(), Path::new(host).join(d.host_file())));
    }
    for (src, dest) in &placed {
        if let Some(dir) = dest.parent() {
            fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        }
        let part = format!("{}.part", dest.display());
        fs::copy(src, &part).map_err(|e| format!("{part}: {e}"))?;
        fs::rename(&part, dest).map_err(|e| format!("{}: {e}", dest.display()))?;
    }
    Ok(())
}

/// The files named `name` (lower case) under `dir`, at any depth. A `dir` that is not there has none.
fn files_named(dir: &Path, name: &str) -> Result<Vec<PathBuf>, String> {
    let mut found = Vec::new();
    if !dir.is_dir() {
        return Ok(found);
    }
    for entry in fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))? {
        let entry = entry.map_err(|e| format!("{}: {e}", dir.display()))?;
        let path = entry.path();
        if entry
            .file_type()
            .map_err(|e| format!("{}: {e}", path.display()))?
            .is_dir()
        {
            found.extend(files_named(&path, name)?);
        } else if entry.file_name().to_string_lossy().to_lowercase() == name {
            found.push(path);
        }
    }
    Ok(found)
}

/// Whether the FL files come from the installer (no manifest at `manifest`) or from `host`, whose files the manifest lists with their SHA-256.
/// A listed file that is missing or differs, or a manifest that lists none, is an error: the installer is not taken again (fail-closed).
fn fl_source(host: &str, manifest: &str) -> Result<FlSource, String> {
    let text = match fs::read_to_string(manifest) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(FlSource::Installer),
        Err(error) => return Err(format!("{manifest}: {error}")),
    };
    let entries = manifest_entries(&text)?;
    if entries.is_empty() {
        return Err(format!("{manifest} lists no files"));
    }
    let paths: Vec<String> = entries
        .iter()
        .map(|(_, rel)| Path::new(host).join(rel).display().to_string())
        .collect();
    let missing: Vec<&String> = paths.iter().filter(|path| !Path::new(path).is_file()).collect();
    if let Some(first) = missing.first() {
        return Err(format!(
            "{manifest}: {} listed file(s) missing from {host}, e.g. {first}",
            missing.len()
        ));
    }
    let digests = sha256_files(&paths)?;
    let differ: Vec<&str> = entries
        .iter()
        .zip(&digests)
        .filter(|(entry, got)| entry.0 != **got)
        .map(|(entry, _)| entry.1.as_str())
        .collect();
    if let Some(first) = differ.first() {
        return Err(format!(
            "{manifest}: {} listed file(s) differ from their SHA-256 in {host}, e.g. {first}",
            differ.len()
        ));
    }
    Ok(FlSource::Extracted)
}

/// The `(SHA-256, relative path)` of each line of an extraction manifest. A path may hold spaces: it is the rest of the line after two spaces.
fn manifest_entries(text: &str) -> Result<Vec<(String, String)>, String> {
    text.lines()
        .map(|line| {
            let digest = line.get(..64).filter(|d| d.bytes().all(|b| b.is_ascii_hexdigit()));
            match (digest, line.get(64..).and_then(|rest| rest.strip_prefix("  "))) {
                (Some(digest), Some(rel)) if !rel.is_empty() => Ok((digest.to_string(), rel.to_string())),
                _ => Err(format!("manifest line is not `SHA-256  relative path`: {line}")),
            }
        })
        .collect()
}

fn usage() -> ExitCode {
    eprintln!("usage: ss-build engine | extract | external | tables | bundle | upload [--no-prune] | prune | endpoint");
    ExitCode::from(2)
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        Some("engine") => {
            if !Path::new("lift/Cargo.toml").is_file() {
                Err("run from the repository root (lift/Cargo.toml is not here)".into())
            } else {
                engine()
            }
        }
        Some("extract") => extract(),
        Some("external") => external(),
        Some("tables") => plugins::generate(false),
        Some("bundle") => bundle(),
        Some("upload") | Some("prune") => match maintenance_command(&args) {
            Some(Maintenance::Upload { prune }) => upload(prune),
            Some(Maintenance::Prune) => prune_stale_r2_assets(),
            None => return usage(),
        },
        Some("endpoint") => endpoint(),
        _ => return usage(),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("ss-build: {message}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        blend2d_fetch_with, build_stats_json, bundle_plan_steps, engine_plan_lines, external_in, external_names,
        external_steps, extra_modules_step, extract_json_string_field, extract_steps, fl_source, lines,
        maintenance_command, manifest_r2_allowlist, percent_decode, place_external_modules, plan, plugins,
        prune_obj_cache, seed_step, stage_lines, stale_r2_keys, upload_steps, vfs_index_chunk_hashes, FlSource,
        Maintenance, Step, EXTRA_GROUPS,
    };
    use std::cell::Cell;
    use std::collections::BTreeSet;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::time::Duration;

    const SHA: &str = "b440e13a623aa949ccce21db53566658425743bb2b21263bcf773d278396e043";
    const URL: &str = "https://example.invalid/blend2d.tar.gz";
    const EMPTY: &[u8] = b"";
    const EMPTY_SHA: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const BAD: &[u8] = b"not the tarball";
    /// An external module's file in the tests: its SHA-256 is that of `printf 'an external module\n'`.
    const MODULE: &[u8] = b"an external module\n";
    const MODULE_SHA: &str = "8babaf75a81d690f3df84316ba2cbc9574219f46a5459bf9d2b02658a61f0629";

    /// A directory `.tmp-ss-build-<name>` in the repository root, removed when the test ends.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Scratch {
            let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../..")
                .join(format!(".tmp-ss-build-{name}"));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).expect("scratch directory");
            Scratch(dir)
        }

        fn path(&self, name: &str) -> String {
            self.0.join(name).display().to_string()
        }

        fn dir(&self) -> String {
            self.0.display().to_string()
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// The engine plan for the two fixed dummy plugins (tests/plugins), so that the recorded text does not change when a plugin is added.
    /// The real plugins only have their stages checked (the names and the order below).
    #[test]
    fn the_real_plan_has_its_stages_in_order() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
        std::env::set_current_dir(&root).expect("the repository root");
        let names: Vec<String> = plan("<bin>")
            .expect("plan")
            .iter()
            .map(|s| s.name.split(" (").next().unwrap_or_default().to_string())
            .collect();
        assert_eq!(
            names,
            [
                "plugins",
                "interp",
                "blend2d",
                "blend2d-compile",
                "blend2d-archive",
                "gen",
                "compile",
                "link",
                "wasm-opt",
                "hybrid"
            ]
        );
    }

    /// The working directory is the repository root (the plans, ci/artifacts.lock and tools/ are read from there).
    fn at_root() {
        std::env::set_current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..")).expect("the repository root");
    }

    /// The plans of the engine, bundle, extract and external commands equal the texts recorded before the `--plan` flag was removed
    /// (tests/plan/*.txt). The engine's binary directory is written as `<bin>`. The upload plan is tested by upload_plan_matches_recorded_text.
    /// The bundle's plan is recorded in bundle.txt.
    #[test]
    fn plans_match_recorded_texts() {
        at_root();
        let dummies: Vec<String> = plugins::read_plugins_from("lift/crates/ss-build/tests/plugins")
            .expect("the dummy plugins")
            .into_iter()
            .map(|d| d.key)
            .collect();
        let engine = engine_plan_lines("<bin>", &dummies).expect("engine plan");
        assert_eq!(engine.join("\n") + "\n", include_str!("../tests/plan/engine.txt"));
        let bundle = bundle_plan_steps(SHA);
        assert_eq!(
            stage_lines("bundle", &bundle).join("\n") + "\n",
            include_str!("../tests/plan/bundle.txt")
        );
        assert_eq!(
            stage_lines("extract", &extract_steps(true, &EXTRA_GROUPS, FlSource::Installer)).join("\n") + "\n",
            include_str!("../tests/plan/extract.txt")
        );
        assert_eq!(
            stage_lines("external", &external_steps().expect("external plan")).join("\n") + "\n",
            include_str!("../tests/plan/external.txt")
        );
    }

    /// The seed step reads seed.args one argument per line. A seed file whose folders have a space (`FL Studio Mobile\Installed`, the
    /// inputs/plugin-classes.tsv line 134 DLL) is then one `--lazy` argument of pack-seed.mjs, not two (Issue #1841).
    #[test]
    fn a_seed_file_with_a_space_is_one_lazy_argument() {
        at_root();
        let row = format!(
            "key\tguest\trole\tsha256\tsize\thook\targs\tomit\nflm.dll\tPlugins\\Fruity\\Generators\\FL Studio Mobile\\Installed\\DLL\\FLMManagedBridge_x64.dll\t補助\t{}\t10\tnone\t\t-\n",
            "a".repeat(64)
        );
        let dlls = plugins::parse_plugin("x", &row).expect("the plugin row");
        let fixed = fs::read_to_string("lift/harness/web/seed.args").expect("the fixed seed arguments");
        let dir = Scratch::new("seed-args");
        fs::write(dir.path("seed.args"), plugins::seed_args(&fixed, &dlls)).expect("seed.args");
        let Step::RunLines(argv, _) = seed_step() else {
            panic!("the seed step reads one argument per line");
        };
        let base = argv.len();
        let mut all = argv;
        all.extend(lines(&dir.path("seed.args")).expect("seed.args"));
        let seed = "lift/out-idle1/inputs/install/Plugins/Fruity/Generators/FL Studio Mobile/Installed/flm.dll";
        let tail: Vec<&str> = all[all.len() - 2..].iter().map(String::as_str).collect();
        assert_eq!(tail, ["--lazy", seed]);
        assert_eq!(all.len(), base + fixed.lines().count() + 2);
    }

    #[test]
    fn external_extra_modules_step_takes_each_group_into_the_external_folder() {
        for group in EXTRA_GROUPS {
            let Step::Run(argv) = extra_modules_step(group) else {
                panic!("a node step");
            };
            assert_eq!(
                argv,
                [
                    "node",
                    "tools/external-inputs/extract.mjs",
                    "--extra",
                    group,
                    "lift/out-app/external-vst3"
                ]
            );
        }
    }

    #[test]
    fn external_absent_is_false() {
        at_root();
        let dir = Scratch::new("external-absent");
        assert_eq!(
            external_in(&dir.dir(), &external_names().expect("ci/artifacts.lock")),
            Ok(false)
        );
    }

    #[test]
    fn external_partly_present_stops() {
        at_root();
        let dir = Scratch::new("external-partly");
        fs::write(dir.path("VitalInstaller.exe"), EMPTY).expect("one installer");
        assert!(external_in(&dir.dir(), &external_names().expect("ci/artifacts.lock")).is_err());
    }

    #[test]
    fn external_ignores_the_lock_rows_without_a_build_path() {
        at_root();
        assert_eq!(
            external_names().expect("ci/artifacts.lock"),
            [
                "Install_Xfer_Serum2_2.1.5.exe",
                "Install_Xfer_OTT_137.exe",
                "VitalInstaller.exe"
            ]
        );
        let plan = stage_lines("external", &external_steps().expect("external plan")).join("\n");
        assert_eq!(plan.matches("aws s3 cp").count(), 3);
        assert!(!plan.contains("Kilohearts") && !plan.contains("Fresh Air") && !plan.contains("GClip"));
        let dir = Scratch::new("external-zip-only");
        fs::write(dir.path("Kilohearts Offline Installer.zip"), EMPTY).expect("the zip");
        assert_eq!(
            external_in(&dir.dir(), &external_names().expect("ci/artifacts.lock")),
            Ok(false)
        );
    }

    /// Issue #2648 (a): without an extraction manifest the FL installer is taken and extracted, and the extraction writes the manifest.
    #[test]
    fn fl_source_without_a_manifest_takes_the_installer() {
        let dir = Scratch::new("fl-no-manifest");
        assert_eq!(
            fl_source(&dir.path("host"), &dir.path("extract-manifest.sha256")),
            Ok(FlSource::Installer)
        );
        let steps = stage_lines("extract", &extract_steps(true, &EXTRA_GROUPS, FlSource::Installer));
        assert!(steps.iter().any(|line| line.starts_with("  aws s3 cp")));
        assert!(steps.iter().any(|line| line.contains("extract-installer.mjs")
            && line.ends_with("--manifest lift/out-app/host/extract-manifest.sha256")));
    }

    /// Issue #2648 (b): when every file of the manifest is there with its SHA-256, the installer is not taken from R2 and the FL extraction is left
    /// out, but the external modules' steps still run.
    #[test]
    fn fl_source_with_a_matching_manifest_takes_nothing_from_r2() {
        let dir = Scratch::new("fl-matching");
        fs::create_dir_all(dir.path("host/Plugins")).expect("host");
        fs::create_dir_all(dir.path("host/FL Studio Mobile/Installed")).expect("host");
        fs::write(dir.path("host/Plugins/a.dll"), EMPTY).expect("a file");
        fs::write(dir.path("host/FL Studio Mobile/Installed/flm.dll"), EMPTY).expect("a file with a space");
        fs::write(
            dir.path("extract-manifest.sha256"),
            format!("{EMPTY_SHA}  FL Studio Mobile/Installed/flm.dll\n{EMPTY_SHA}  Plugins/a.dll\n"),
        )
        .expect("the manifest");
        assert_eq!(
            fl_source(&dir.path("host"), &dir.path("extract-manifest.sha256")),
            Ok(FlSource::Extracted)
        );
        let steps = stage_lines("extract", &extract_steps(true, &EXTRA_GROUPS, FlSource::Extracted));
        assert!(!steps
            .iter()
            .any(|line| line.contains("aws") || line.contains("extract-installer")));
        let external = steps
            .iter()
            .filter(|line| line.contains("tools/external-inputs/extract.mjs"))
            .count();
        assert_eq!(external, 1 + EXTRA_GROUPS.len());
    }

    /// Issue #2648 (c): a listed file whose SHA-256 differs stops the run; the installer is not taken again.
    #[test]
    fn fl_source_stops_when_a_listed_file_differs() {
        let dir = Scratch::new("fl-differ");
        fs::create_dir_all(dir.path("host/Plugins")).expect("host");
        fs::write(dir.path("host/Plugins/a.dll"), BAD).expect("a changed file");
        fs::write(
            dir.path("extract-manifest.sha256"),
            format!("{EMPTY_SHA}  Plugins/a.dll\n"),
        )
        .expect("the manifest");
        let err = fl_source(&dir.path("host"), &dir.path("extract-manifest.sha256")).unwrap_err();
        assert!(err.contains("differ") && err.contains("Plugins/a.dll"), "{err}");
    }

    /// Issue #2648 (d): a listed file that is missing stops the run; the installer is not taken again.
    #[test]
    fn fl_source_stops_when_a_listed_file_is_missing() {
        let dir = Scratch::new("fl-missing");
        fs::create_dir_all(dir.path("host/Plugins")).expect("host");
        fs::write(dir.path("host/Plugins/a.dll"), EMPTY).expect("a file");
        fs::write(
            dir.path("extract-manifest.sha256"),
            format!("{EMPTY_SHA}  Plugins/a.dll\n{EMPTY_SHA}  Plugins/b.dll\n"),
        )
        .expect("the manifest");
        let err = fl_source(&dir.path("host"), &dir.path("extract-manifest.sha256")).unwrap_err();
        assert!(err.contains("missing") && err.contains("Plugins/b.dll"), "{err}");
    }

    #[test]
    fn a_manifest_that_lists_no_file_or_has_a_bad_line_stops() {
        let dir = Scratch::new("fl-manifest-text");
        fs::write(dir.path("extract-manifest.sha256"), "").expect("an empty manifest");
        assert!(fl_source(&dir.path("host"), &dir.path("extract-manifest.sha256")).is_err());
        fs::write(dir.path("extract-manifest.sha256"), "not-a-digest  Plugins/a.dll\n").expect("a bad line");
        assert!(fl_source(&dir.path("host"), &dir.path("extract-manifest.sha256")).is_err());
    }

    /// The external module row (Issue #1838) of a plugin.tsv text: its key, its file in Common Files\VST3, its SHA-256 and its size.
    fn external_row(key: &str, file: &str, sha: &str, size: u64) -> Vec<plugins::Dll> {
        let text = format!(
            "key\tguest\trole\tsha256\tsize\thook\targs\tomit\n{key}\tVST3\\{file}\t本体\t{sha}\t{size}\tnone\t\t-\n"
        );
        plugins::parse_plugin("ott", &text).expect("an external module row")
    }

    /// Issue #2814: from a restored host folder the external module is placed at its host file, taken from the file of its name (in any case, at
    /// any depth) whose size and SHA-256 are the row's. The other files of that name, of another size or another SHA-256, are not taken.
    #[test]
    fn an_external_module_is_placed_at_its_host_file_from_the_host_folder() {
        let dir = Scratch::new("external-place");
        fs::create_dir_all(dir.path("modules/other")).expect("modules");
        fs::create_dir_all(dir.path("modules/a")).expect("modules");
        fs::create_dir_all(dir.path("modules/VST3/deep")).expect("modules");
        fs::write(dir.path("modules/other/OTT.vst3"), EMPTY).expect("another size");
        fs::write(dir.path("modules/a/ott.vst3"), b"AN EXTERNAL MODULE\n").expect("another SHA-256");
        fs::write(dir.path("modules/VST3/deep/OTT.vst3"), MODULE).expect("the module");
        let dlls = external_row("effects.ott.ott.dll", "OTT.vst3", MODULE_SHA, MODULE.len() as u64);
        place_external_modules(&dlls, &dir.path("modules"), &dir.path("host")).expect("placed");
        let host = Path::new(&dir.path("host")).join(dlls[0].host_file());
        assert_eq!(
            host,
            Path::new(&dir.path("host")).join("lift/out-plugins/effects.ott.ott.dll")
        );
        assert_eq!(fs::read(&host).expect("the placed module"), MODULE);
        assert!(!Path::new(&format!("{}.part", host.display())).exists());
    }

    /// Issue #2891: a VST3 row (`VST3\kHs Filter.vst3`) takes the installer's 64-bit file of the same name (`kHs Filter.vst3_64`), and a shared core row
    /// (`ProgramData\Kilohearts\HeartCore.core_64`) its own file; each is placed at its host file by its size and SHA-256. A missing core stops the placement.
    #[test]
    fn a_vst3_row_takes_its_64_bit_file_and_a_core_row_its_own_file() {
        const CORE: &[u8] = b"a shared core\n";
        const CORE_SHA: &str = "3bf25dda42a07c2ec66ce7f3cf4aa975977a17b1eb7e73bb4ef3c971655e7817";
        let dir = Scratch::new("external-64");
        fs::create_dir_all(dir.path("modules/x")).expect("modules");
        fs::write(dir.path("modules/x/kHs Filter.vst3_64"), MODULE).expect("the 64-bit module");
        fs::write(dir.path("modules/x/HeartCore.core_64"), CORE).expect("the core");
        let text = format!(
            "key\tguest\trole\tsha256\tsize\thook\targs\tomit\neffects.khs.khs_filter.dll\tVST3\\kHs Filter.vst3\t本体\t{MODULE_SHA}\t{}\tnone\t\t-\nkilohearts.heartcore.heartcore_64.dll\tProgramData\\Kilohearts\\HeartCore.core_64\t補助\t{CORE_SHA}\t{}\tnone\t\t-\n",
            MODULE.len(),
            CORE.len()
        );
        let dlls = plugins::parse_plugin("khs", &text).expect("the module and the core rows");
        place_external_modules(&dlls, &dir.path("modules"), &dir.path("host")).expect("placed");
        let host = dir.path("host");
        assert_eq!(
            fs::read(Path::new(&host).join(dlls[0].host_file())).expect("the module"),
            MODULE
        );
        assert_eq!(
            fs::read(Path::new(&host).join(dlls[1].host_file())).expect("the core"),
            CORE
        );
        let missing = plugins::parse_plugin(
            "khs",
            &text.replace("Kilohearts\\HeartCore.core_64", "Kilohearts\\Other.core_64"),
        )
        .expect("rows");
        assert!(place_external_modules(&missing, &dir.path("modules"), &dir.path("host2")).is_err());
        assert!(!Path::new(&dir.path("host2")).join(missing[0].host_file()).exists());
    }

    /// Issue #2814: a row whose module is missing, of another SHA-256 or of another size stops the placement, and nothing is placed, not even for
    /// the row whose module is there.
    #[test]
    fn an_external_module_without_its_file_stops_and_places_nothing() {
        let dir = Scratch::new("external-missing");
        fs::create_dir_all(dir.path("modules")).expect("modules");
        fs::write(dir.path("modules/ott.vst3"), MODULE).expect("the module");
        let there = external_row("effects.ott.ott.dll", "OTT.vst3", MODULE_SHA, MODULE.len() as u64);
        let cases = [
            (
                "the module is missing",
                external_row("effects.ott.vital.dll", "Vital.vst3", MODULE_SHA, 19),
            ),
            (
                "the SHA-256 differs",
                external_row("effects.ott.vital.dll", "OTT.vst3", EMPTY_SHA, 19),
            ),
            (
                "the size differs",
                external_row("effects.ott.vital.dll", "OTT.vst3", MODULE_SHA, 20),
            ),
        ];
        for (what, missing) in cases {
            let mut dlls = there.clone();
            dlls.extend(missing);
            let err = place_external_modules(&dlls, &dir.path("modules"), &dir.path("host")).unwrap_err();
            assert!(
                err.contains("no file named") && err.contains("effects.ott.vital.dll"),
                "{what}: {err}"
            );
            assert!(!Path::new(&dir.path("host")).exists(), "{what}: nothing is placed");
        }
    }

    /// Issue #2814: without an external module's row nothing is placed, and the host folder is not made.
    #[test]
    fn no_external_row_places_nothing() {
        let dir = Scratch::new("external-none");
        let fl = plugins::parse_plugin(
            "x",
            &format!("key\tguest\trole\tsha256\tsize\thook\targs\tomit\nflm.dll\tPlugins\\Fruity\\Generators\\FL Studio Mobile\\Installed\\DLL\\FLMManagedBridge_x64.dll\t補助\t{EMPTY_SHA}\t10\tnone\t\t-\n"),
        )
        .expect("the FL row");
        place_external_modules(&fl, &dir.path("modules"), &dir.path("host")).expect("nothing to place");
        assert!(!Path::new(&dir.path("host")).exists());
    }

    #[test]
    fn upload_plan_matches_recorded_text() {
        assert_eq!(
            stage_lines("upload", &upload_steps(true)).join("\n") + "\n",
            include_str!("../tests/plan/upload.txt")
        );
    }

    #[test]
    fn upload_without_prune_stops_after_the_manifest() {
        let full = stage_lines("upload", &upload_steps(true));
        let without = stage_lines("upload", &upload_steps(false));
        assert_eq!(without[0], "stage upload: 4 step(s)");
        assert_eq!(without[1..], full[1..full.len() - 1]);
        assert!(!without.iter().any(|line| line.contains("prune")));
    }

    #[test]
    fn maintenance_arguments_choose_upload_or_prune() {
        let args = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<String>>();
        assert_eq!(
            maintenance_command(&args(&["upload"])),
            Some(Maintenance::Upload { prune: true })
        );
        assert_eq!(
            maintenance_command(&args(&["upload", "--no-prune"])),
            Some(Maintenance::Upload { prune: false })
        );
        assert_eq!(maintenance_command(&args(&["prune"])), Some(Maintenance::Prune));
        assert_eq!(maintenance_command(&args(&["upload", "--no-prune", "x"])), None);
        assert_eq!(maintenance_command(&args(&["upload", "x"])), None);
        assert_eq!(maintenance_command(&args(&["upload", "--prune"])), None);
        assert_eq!(maintenance_command(&args(&["prune", "x"])), None);
        assert_eq!(maintenance_command(&args(&["prune", "--no-prune"])), None);
    }

    #[test]
    fn percent_decode_handles_hash_and_spaces() {
        assert_eq!(
            percent_decode("ss-Oz/PL_TLO_05_With%20You_A_D%23m_Dry.7e6295fff198.ogg").expect("decode"),
            "ss-Oz/PL_TLO_05_With You_A_D#m_Dry.7e6295fff198.ogg"
        );
        assert!(percent_decode("bad%2").is_err());
        assert!(percent_decode("bad%ZZ").is_err());
    }

    #[test]
    fn manifest_allowlist_and_stale_prune_work() {
        let sample = r#"{
            "engine": { "wasm": { "url": "/assets/ss-Oz/engine.aaaa.wasm" } },
            "seedPack": { "url": "/assets/ss-Oz/seed.bbbb.sspack" },
            "dllPack": { "url": "/assets/ss-Oz/dll.cccc.sspack" },
            "lazy": [
                { "url": "/assets/ss-Oz/A%20D%23m.dddd.ogg" }
            ],
            "vfsTree": {
                "index": { "url": "/assets/ss-Oz/vfs-index.bin" },
                "chunkPrefix": "/assets/ss-Oz/",
                "chunks": 3
            }
        }"#;
        let index = vfs_index_sample([&[0xaa; 32], &[0xbb; 32], &[0xcc; 32]]);
        let keep = manifest_r2_allowlist(sample, &index).expect("allowlist");
        assert!(keep.contains("manifest.json"));
        assert!(keep.contains("ss-Oz/manifest.json"));
        assert!(keep.contains("ss-Oz/build-stats.json"));
        assert!(keep.contains("ss-Oz/engine.aaaa.wasm"));
        assert!(keep.contains("ss-Oz/A D#m.dddd.ogg"));
        assert!(keep.contains("ss-Oz/vfs-index.bin"));
        let remote = vec![
            "manifest.json".into(),
            "ss-Oz/engine.aaaa.wasm".into(),
            "ss-Oz/engine.old.wasm".into(),
            "ss-Oz/A D#m.dddd.ogg".into(),
            "ss-engine-ci-dead/old.wasm".into(),
        ];
        assert_eq!(
            stale_r2_keys(&remote, &keep),
            vec!["ss-Oz/engine.old.wasm", "ss-engine-ci-dead/old.wasm"]
        );
        assert!(manifest_r2_allowlist("{}", &[]).is_err());
        let without_vfs = r#"{ "seedPack": { "url": "/assets/ss-Oz/seed.bbbb.sspack" } }"#;
        assert!(manifest_r2_allowlist(without_vfs, &index).is_err());
        let list_json = r#"{"Contents":[{"Key":"a/b\"c.wasm"},{"Key":"d.ogg"}],"NextContinuationToken":"tok1"}"#;
        assert_eq!(
            extract_json_string_field(list_json, "Key").expect("keys"),
            vec!["a/b\"c.wasm", "d.ogg"]
        );
        assert_eq!(
            extract_json_string_field(list_json, "NextContinuationToken").expect("tok"),
            vec!["tok1"]
        );
    }

    /// An FLVFSIX1 v1 index of two streams (one brotli stream of two chunks, one identity stream of one chunk), with no entries.
    fn vfs_index_sample(hashes: [&[u8; 32]; 3]) -> Vec<u8> {
        let mut index = b"FLVFSIX1".to_vec();
        index.extend_from_slice(&1u32.to_le_bytes());
        index.extend_from_slice(&1u32.to_le_bytes());
        index.extend_from_slice(&0u32.to_le_bytes());
        index.extend_from_slice(&0u64.to_le_bytes());
        index.extend_from_slice(&[2, 0, 0, 1, b'C']);
        index.extend_from_slice(&[1, b'a', 1, 0x80, 0x80, 0x40, 2, 2]);
        index.extend_from_slice(hashes[0]);
        index.extend_from_slice(hashes[1]);
        index.extend_from_slice(&[1, b'b', 0, 1, 1, 1]);
        index.extend_from_slice(hashes[2]);
        index
    }

    #[test]
    fn manifest_allowlist_keeps_every_chunk_the_vfs_index_names() {
        let (a, b, c) = ([0xaa; 32], [0xbb; 32], [0xcc; 32]);
        let index = vfs_index_sample([&a, &b, &c]);
        assert_eq!(
            vfs_index_chunk_hashes(&index).expect("chunks"),
            vec!["aa".repeat(32), "bb".repeat(32), "cc".repeat(32)]
        );
        let manifest = r#"{
            "engine": { "wasm": { "url": "/assets/ss-Oz/engine.aaaa.wasm" } },
            "seedPack": { "url": "/assets/ss-Oz/seed.bbbb.sspack" },
            "dllPack": { "url": "/assets/ss-Oz/dll.cccc.sspack" },
            "vfsTree": {
                "index": { "url": "/assets/ss-Oz/vfs-index.bin" },
                "chunkPrefix": "/assets/ss-Oz/",
                "chunks": 3
            }
        }"#;
        let keep = manifest_r2_allowlist(manifest, &index).expect("allowlist");
        assert!(keep.contains("ss-Oz/vfs-index.bin"));
        assert!(keep.contains(&format!("ss-Oz/{}.chk", "aa".repeat(32))));
        assert!(keep.contains(&format!("ss-Oz/{}.chk", "bb".repeat(32))));
        assert!(keep.contains(&format!("ss-Oz/{}.chk", "cc".repeat(32))));
        let remote = vec![
            format!("ss-Oz/{}.chk", "dd".repeat(32)),
            format!("ss-Oz/{}.chk", "cc".repeat(32)),
        ];
        assert_eq!(
            stale_r2_keys(&remote, &keep),
            vec![format!("ss-Oz/{}.chk", "dd".repeat(32))]
        );
        assert!(manifest_r2_allowlist(manifest, &index[..index.len() - 1]).is_err());
        assert!(manifest_r2_allowlist(manifest, b"NOTVFS").is_err());
        let two_prefixes = r#"{ "chunkPrefix": "/assets/a/", "x": { "chunkPrefix": "/assets/b/" } }"#;
        assert!(manifest_r2_allowlist(two_prefixes, &index).is_err());
    }

    fn scripted<'a>(
        outcomes: &'a [Result<&'static [u8], &'static str>],
        calls: &'a Cell<usize>,
    ) -> impl FnMut(&str, &str) -> Result<(), String> + 'a {
        move |_url: &str, part: &str| -> Result<(), String> {
            let n = calls.get();
            calls.set(n + 1);
            match outcomes.get(n).ok_or("no outcome for this attempt")? {
                Ok(bytes) => fs::write(part, bytes).map_err(|e| e.to_string()),
                Err(message) => Err(message.to_string()),
            }
        }
    }

    #[test]
    fn blend2d_fetch_retries_then_succeeds() {
        let dir = Scratch::new("retry");
        let tarball = dir.path("blend2d.tar.gz");
        let outcomes = [Err("curl 22"), Err("curl 28"), Ok(EMPTY)];
        let calls = Cell::new(0);
        let mut waits = Vec::new();
        let result = blend2d_fetch_with(
            URL,
            &tarball,
            EMPTY_SHA,
            &mut scripted(&outcomes, &calls),
            &mut |wait: Duration| waits.push(wait),
        );
        assert_eq!(result, Ok(()));
        assert_eq!(calls.get(), 3);
        assert_eq!(waits, [Duration::from_secs(10), Duration::from_secs(30)]);
        assert_eq!(fs::read(&tarball).expect("the tarball"), EMPTY);
    }

    #[test]
    fn blend2d_fetch_retries_on_sha_mismatch_and_reuses_valid_tarball() {
        let dir = Scratch::new("sha-reuse");
        let tarball = dir.path("blend2d.tar.gz");
        fs::write(&tarball, BAD).expect("bad tarball");
        let outcomes = [Ok(EMPTY)];
        let calls = Cell::new(0);
        let mut waits = Vec::new();
        assert_eq!(
            blend2d_fetch_with(
                URL,
                &tarball,
                EMPTY_SHA,
                &mut scripted(&outcomes, &calls),
                &mut |wait: Duration| waits.push(wait),
            ),
            Ok(())
        );
        assert_eq!(calls.get(), 1);
        assert!(waits.is_empty());
        let calls2 = Cell::new(0);
        assert_eq!(
            blend2d_fetch_with(URL, &tarball, EMPTY_SHA, &mut scripted(&[], &calls2), &mut |_| panic!(
                "unexpected wait"
            ),),
            Ok(())
        );
        assert_eq!(calls2.get(), 0);
    }

    #[test]
    fn build_stats_json_aggregates_aot_and_manifest_sizes() {
        let dir = Scratch::new("build-stats");
        fs::write(
            dir.path("n-fle.tsv"),
            "va\tinsns\tnative_bytes\twasm_code_bytes\tsig_in\tsig_out\telided\tstatus\tindirect\n\
             0x1000\t10\t40\t120\t0x0\t0x0\t0x0\tok\tfit\n\
             0x2000\t20\t80\t0\t0x0\t0x0\t0x0\topaque\t\n",
        )
        .expect("n-fle.tsv");
        fs::write(
            dir.path("n-dsp.tsv"),
            "va\tinsns\tnative_bytes\twasm_code_bytes\tsig_in\tsig_out\telided\tstatus\tindirect\n\
             0x3000\t5\t20\t60\t0x0\t0x0\t0x0\tok\tfit\n\
             0x4000\t8\t32\t96\t0x0\t0x0\t0x0\tok\tfit\n",
        )
        .expect("n-dsp.tsv");
        let manifest = r#"{
            "engine": {
                "wasm": { "url": "/assets/ss-Oz/engine.wasm", "size": 140000000, "encodedSize": 16000000 }
            },
            "seedPack": { "url": "/assets/ss-Oz/seed.sspack", "size": 63000000, "encodedSize": 28000000 },
            "dllPack": { "url": "/assets/ss-Oz/dll.sspack", "size": 77000000, "encodedSize": 15000000 }
        }"#;
        let json = build_stats_json(Path::new(&dir.dir()), manifest).expect("build-stats");
        assert!(json.contains("\"aotFunctions\": 3,"));
        assert!(json.contains("\"totalFunctions\": 4,"));
        assert!(json.contains("\"aotCoveragePct\": 75.00,"));
        assert!(json.contains("\"wasmRawBytes\": 140000000,"));
        assert!(json.contains("\"wasmBrBytes\": 16000000,"));
        assert!(json.contains("\"seedBrBytes\": 28000000,"));
        assert!(json.contains("\"bootTransferBrBytes\": 59000000"));
    }

    #[test]
    fn build_stats_json_fails_closed_when_reports_are_missing_or_empty() {
        let manifest = r#"{
            "engine": {
                "wasm": { "url": "/assets/ss-Oz/engine.wasm", "size": 100, "encodedSize": 50 }
            },
            "seedPack": { "url": "/assets/ss-Oz/seed.sspack", "size": 100, "encodedSize": 40 },
            "dllPack": { "url": "/assets/ss-Oz/dll.sspack", "size": 100, "encodedSize": 30 }
        }"#;
        let empty_dir = Scratch::new("build-stats-empty");
        let err = build_stats_json(Path::new(&empty_dir.dir()), manifest).unwrap_err();
        assert!(err.contains("no n-*.tsv reports found"), "unexpected error: {err}");

        fs::write(
            empty_dir.path("n-empty.tsv"),
            "va\tinsns\tnative_bytes\twasm_code_bytes\tsig_in\tsig_out\telided\tstatus\tindirect\n",
        )
        .expect("n-empty.tsv");
        let err_zero = build_stats_json(Path::new(&empty_dir.dir()), manifest).unwrap_err();
        assert!(
            err_zero.contains("0 functions"),
            "unexpected error for header-only report: {err_zero}"
        );
    }

    #[test]
    fn prune_obj_cache_removes_stale_entries_and_preserves_active_and_sentinel_files() {
        let dir = Scratch::new("obj-cache-prune");
        let cache = Path::new(dir.dir().as_str()).to_path_buf();
        let active_o = "aaaa.o";
        let active_headers = "bbbb.headers";
        let stale_o = "cccc.o";
        let stale_headers = "dddd.headers";
        let stale_part = "eeee.o.part";
        let stale_dep = "ffff.d";
        let sentinel = ".keep";
        for name in [
            active_o,
            active_headers,
            stale_o,
            stale_headers,
            stale_part,
            stale_dep,
            sentinel,
        ] {
            fs::write(cache.join(name), name.as_bytes()).expect(name);
        }

        // Empty active set must never wipe cache_dir.
        assert_eq!(prune_obj_cache(&cache, &BTreeSet::new()), 0);
        assert!(cache.join(stale_o).is_file());

        let active: BTreeSet<String> = [active_o.to_string(), active_headers.to_string()].into();
        assert_eq!(prune_obj_cache(&cache, &active), 4);
        assert!(cache.join(active_o).is_file());
        assert!(cache.join(active_headers).is_file());
        assert!(cache.join(sentinel).is_file());
        assert!(!cache.join(stale_o).exists());
        assert!(!cache.join(stale_headers).exists());
        assert!(!cache.join(stale_part).exists());
        assert!(!cache.join(stale_dep).exists());
    }
}
