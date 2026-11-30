//! fe-build (decision 0412): the engine steps of deploy.yml as one program. Each process gets the arguments the
//! deploy step gave it, and the working directory is the repository root, so the source paths the compiler sees
//! (and the strings it puts in the wasm) are the same as before. The lists and argument files stay where they are.
//!
//! usage: fe-build engine | extract | external | tables | bundle | upload | endpoint
//! The plans (the stages and steps in run order) are functions that the tests compare with tests/plan/*.txt.

use std::collections::BTreeSet;
use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

mod plugins;

const OUT_APP_DIR: &str = "lift/out-app";
const HARNESS_DIR: &str = "lift/harness";
/// Issue #1362: the FL Cloud offline page of the installer (System\Internet, taken with the resources of an Issue that has the `resources` label). A lazy file of the bundle when it is there: the
/// Browser panel's face shows it after the Navigate of the cloud tab (app/src/ui/webview2-surface.ts). Nothing is packed when it is not there.
const OFFLINE_PAGE_SRC: &str = "lift/out-app/host-extra/resources/System/Internet/error-offline.html";
const OFFLINE_PAGE_PATH: &str = "resources/System/Internet/error-offline.html";
const R2_BUCKET: &str = "s3://fl-web-assets/";
const R2_BUCKET_NAME: &str = "fl-web-assets";
const ARTIFACT_BUCKET: &str = "s3://fl-web-artifacts/";
/// The external plugins' wasm (the lazy files of pack.args whose source is here) is built from the installers (external_present).
const PLUGINS_DIR: &str = "lift/out-app/plugins/";
/// The external plugins' installers (keys of ci/artifacts.lock) that `external` takes, one per line: the three that plugin_steps builds from. The other rows of
/// the lock are not taken here. tools/external-inputs/check.mjs and the external steps of agent.yml read the same file. A new plugin is added there together with its build in plugin_steps.
const EXTERNAL_INSTALLERS: &str = include_str!("../../../../ci/external-installers.txt");
const INSTALLER: &str = "s3://fl-web-artifacts/installers/flstudio_win64_26.1.7.5653.exe";
const RUST_RT_LIB: &str = "lift/target/wasm32-unknown-unknown/release/libfe_rt_rust.a";
const RUST_RT_FORCE_SYMS: [&str; 18] = [
    "fle_reg_restore_saved",
    "fle_kept_file_put",
    "fle_kept_file_del",
    "fle_kept_dir_make",
    "fle_imp_RegDeleteKeyExW",
    "fle_cursor_picture",
    "fle_cursor_load_named",
    "fle_icon_group_pick",
    "fle_res_version_block",
    "fle_res_version_block_of",
    "fle_res_version_block_from_pe",
    "fle_res_cursor_group_ok",
    "fle_res_cursor_group_ok_at",
    "fle_imp_LockResource",
    "fle_rt_path_parse",
    "fle_rt_wild_match",
    "fle_rt_is_windows_device",
    "fle_rt_img_decode",
];
const INTERP_LIB: &str = "lift/crates/fe-interp/target/wasm32-unknown-unknown/release/libfe_interp.a";
const ENGINE_DIRS: [&str; 10] = [
    "obj/rt", "obj/h", "obj/fle", "obj/mod", "obj/b2d", "web", "hyb", "seed", "dll", "bundle",
];

enum Step {
    Mkdir(Vec<String>),
    Run(Vec<String>),
    /// a compiler call that makes the object (the second argument is the source, the third the object); its object is kept in OBJ_CACHE_DIR (Issue #1568)
    Compile(Vec<String>, String, String),
    /// bare wasm-ld link: base argv (wasm-ld + @link.rsp + fixed objs), exports.rsp (stripped of -Wl,); libfe_interp.a and sysroot CRT/libs appended at run time
    Link(Vec<String>, String),
    /// builds `lift/crates/fe-interp` staticlib for wasm32-unknown-unknown with atomics+bulk-memory+simd128
    BuildInterp,
    /// the arguments are the command's, then one argument per line of the file (read when the step runs: the file is generated)
    RunLines(Vec<String>, String),
    /// the arguments are the command's, then the lines of pack.args (read when the step runs; without the external plugins, their lazy files are left out)
    RunPack(Vec<String>, bool),
    /// the arguments are the command's, then the words of the file (read when the step runs: the file is generated)
    RunWords(Vec<String>, String),
    CopyDlls,
    Copy(String, String),
    /// the plugin tables under lift/out-app/plugins (with the bases when true)
    Generate(bool),
    /// removes stale objects from s3://fl-web-assets/ not referenced by the newly uploaded manifest.json (L-103)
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
            Step::BuildInterp => format!("cargo build --release --locked --target wasm32-unknown-unknown --manifest-path lift/crates/fe-interp/Cargo.toml -> {INTERP_LIB}"),
            Step::RunLines(argv, file) => format!("{} @lines {file}", argv.join(" ")),
            Step::RunPack(argv, external) => format!("{} @lines {}/pack.args{}", argv.join(" "), plugins::OUT_DIR, if *external { "" } else { ", without the external plugins' lazy files" }),
            Step::RunWords(argv, file) => format!("{} @words {file}", argv.join(" ")),
            Step::CopyDlls => format!("copy {OUT_APP_DIR}/gen/dll/*.dll and {OUT_APP_DIR}/host/binaries/win64/FLEngine_x64.dll to {OUT_APP_DIR}/dll/"),
            Step::Copy(from, to) => format!("copy {from} to {to}"),
            Step::Generate(with_bases) => format!("plugins: tables under {} from lift/plugins/*/plugin.tsv (bases: {with_bases})", plugins::OUT_DIR),
            Step::PruneR2Assets => format!(
                "prune stale {R2_BUCKET} objects not referenced by {OUT_APP_DIR}/bundle/raw/fl-Oz/manifest.json"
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
        if name.starts_with("fle_") && name.ends_with(".c") {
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

fn plan(bin: &str) -> Result<Vec<Stage>, String> {
    plan_with(bin, &plugins::keys()?)
}

/// The stages of the Zero-Clift engine build.
fn plan_with(bin: &str, _keys: &[String]) -> Result<Vec<Stage>, String> {
    let fe_wasmgen = format!("{bin}/fe-wasmgen");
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

    let mut gen_steps = vec![Step::Mkdir(
        ENGINE_DIRS.iter().map(|dir| format!("{OUT_APP_DIR}/{dir}")).collect(),
    )];
    let gen_args = vec![
        fe_wasmgen.clone(),
        "gen-tables".into(),
        "--modules".into(),
        format!("{}/modules.tsv", plugins::OUT_DIR),
        "--fle-args".into(),
        format!("{HARNESS_DIR}/b2d2/fle.args"),
        "--core-hyb".into(),
        format!("{HARNESS_DIR}/hyb/hyb-args.tsv"),
        "--host".into(),
        format!("{OUT_APP_DIR}/host"),
        "--out".into(),
        format!("{OUT_APP_DIR}/gen"),
        "--extra-rows".into(),
        format!("{HARNESS_DIR}/fruity-rows.txt"),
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
    compile.push(compile_unit(&h_flags, &["-DFLE_FRUITY=1"], &main_two, &obj_path));
    h_objs.push(obj_path);
    for src in words(&format!("{HARNESS_DIR}/two/harness-inputs.txt"))? {
        let obj_path = format!("{OUT_APP_DIR}/obj/h/{}.o", stem(&src));
        compile.push(compile_unit(&h_flags, &[], &src, &obj_path));
        h_objs.push(obj_path);
    }
    let common = format!("{OUT_APP_DIR}/gen/common.c");
    let common_obj = format!("{OUT_APP_DIR}/obj/mod/common.o");
    compile.push(compile_unit(&unit_flags, &[], &common, &common_obj));
    let b2d_swap = format!("{HARNESS_DIR}/b2d1/b2d_swap.c");
    compile.push(Step::Compile(
        vec![
            "clang".into(),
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
        "fe-rt-rust".into(),
        "--lib".into(),
        "--".into(),
        "-C".into(),
        "target-feature=+atomics,+bulk-memory,+mutable-globals".into(),
        "-C".into(),
        "opt-level=s".into(),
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

    let mut wasm_opt_argv = vec!["wasm-opt".to_string()];
    wasm_opt_argv.extend(lines(&format!("{HARNESS_DIR}/web/wasm-opt-c.cmd"))?);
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
            Step::RunLines(vec![fe_wasmgen], hybrid_cmd),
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

/// A compile step with its object kept under the key of its inputs. A hit copies the object and compiles nothing. A miss compiles (with -MMD -MF,
/// so that the headers it read are known), then keeps the object under the key of those headers. A compile whose headers cannot be read is not kept.
fn compile_cached(argv: &[String], src: &str, obj: &str) -> Result<(), String> {
    let full_argv = with_sysroot(argv)?;
    let prekey = compile_prekey(&full_argv, src)?;
    let headers_file = format!("{OBJ_CACHE_DIR}/{prekey}.headers");
    if let Ok(text) = fs::read_to_string(&headers_file) {
        let headers: Vec<String> = text.lines().map(String::from).collect();
        if let Ok(key) = compile_key(&prekey, &headers) {
            let entry = format!("{OBJ_CACHE_DIR}/{key}.o");
            if Path::new(&entry).is_file() {
                fs::copy(&entry, obj).map_err(|e| format!("{entry} to {obj}: {e}"))?;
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
    fs::write(&headers_file, headers.join("\n") + "\n").map_err(|e| format!("{headers_file}: {e}"))
}

/// Builds the compact Rust x86-64 interpreter fallback `libfe_interp.a` for wasm32-unknown-unknown.
fn build_interp() -> Result<(), String> {
    let mut cmd = Command::new("cargo");
    cmd.args([
        "build",
        "--release",
        "--locked",
        "--target",
        "wasm32-unknown-unknown",
        "--manifest-path",
        "lift/crates/fe-interp/Cargo.toml",
    ]);
    cmd.env(
        "RUSTFLAGS",
        "-C target-feature=+atomics,+bulk-memory,+mutable-globals,+simd128 -C panic=abort",
    );
    exec(&mut cmd, "cargo build fe-interp")
}

/// Probes whether `wasm-ld` accepts `--no-stack-first` (added in LLVM 21/22 when `--stack-first` became the default;
/// LLVM 20 already defaults to non-stack-first and rejects the flag).
fn wasm_ld_supports_no_stack_first(wasm_ld: &str) -> bool {
    Command::new(wasm_ld)
        .arg("--help")
        .output()
        .is_ok_and(|out| String::from_utf8_lossy(&out.stdout).contains("--no-stack-first"))
}

/// Bare wasm-ld link: strips `-Wl,` from `exports.rsp` into a response file, appends `libfe_interp.a` and the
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
    match step {
        Step::Mkdir(dirs) => {
            for dir in dirs {
                fs::create_dir_all(dir).map_err(|e| format!("mkdir {dir}: {e}"))?;
            }
            Ok(())
        }
        Step::Run(argv) => exec(Command::new(&argv[0]).args(&argv[1..]), &argv[0]),
        Step::Compile(argv, src, obj) => compile_cached(argv, src, obj),
        Step::Link(argv, exports_rsp) => link_wasm(argv, exports_rsp),
        Step::BuildInterp => build_interp(),
        Step::RunLines(argv, file) => {
            let mut all = argv.clone();
            all.extend(lines(file)?);
            exec(Command::new(&all[0]).args(&all[1..]), &all[0])
        }
        Step::RunWords(argv, file) => {
            let mut all = argv.clone();
            all.extend(words(file)?);
            exec(Command::new(&all[0]).args(&all[1..]), &all[0])
        }
        Step::RunPack(argv, external) => {
            let mut all = argv.clone();
            all.extend(pack_args(*external)?);
            exec(Command::new(&all[0]).args(&all[1..]), &all[0])
        }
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
        Step::PruneR2Assets => prune_stale_r2_assets(),
    }
}

fn run_parallel(steps: &[Step]) -> Result<(), String> {
    let next = AtomicUsize::new(0);
    let failed: Mutex<Option<String>> = Mutex::new(None);
    let workers = std::thread::available_parallelism().map_or(2, |n| n.get());
    std::thread::scope(|s| {
        for _ in 0..workers {
            s.spawn(|| loop {
                let index = next.fetch_add(1, Ordering::SeqCst);
                let Some(step) = steps.get(index) else { break };
                if let Err(message) = run(step) {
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
    for stage in plan(&bin)? {
        let par = if stage.parallel { ", parallel" } else { "" };
        println!("stage {}: {} step(s){par}", stage.name, stage.steps.len());
        let started = std::time::Instant::now();
        let cpu_before = cpu_ticks()?;
        if stage.parallel {
            run_parallel(&stage.steps)?;
        } else {
            for step in &stage.steps {
                run(step)?;
            }
        }
        let secs = started.elapsed().as_secs_f64();
        let cpu_pct = (cpu_ticks()? - cpu_before) as f64 / ticks / (secs * cpus) * 100.0;
        println!("stage {} took {secs:.1} s, cpu {cpu_pct:.1} %", stage.name);
        table.push((stage.name, secs, cpu_pct));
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

fn seed_step() -> Step {
    Step::RunWords(
        vec!["node".into(), "app/scripts/pack-seed.mjs".into()],
        format!("{}/seed.args", plugins::OUT_DIR),
    )
}

/// The arguments of pack.args (one per line; plugins::generate writes it). Without the external plugins' installers (`external` false),
/// the --lazy-file of a plugin's wasm (its source under lift/out-app/plugins/) is left out, and each one is said on stderr.
fn pack_args(external: bool) -> Result<Vec<String>, String> {
    Ok(keep_lazies(
        &lines(&format!("{}/pack.args", plugins::OUT_DIR))?,
        external,
    ))
}

fn keep_lazies(args: &[String], external: bool) -> Vec<String> {
    let mut kept = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let plugin = args[i] == "--lazy-file" && args.get(i + 1).is_some_and(|v| v.starts_with(PLUGINS_DIR));
        if plugin && !external {
            eprintln!(
                "fe-build: 外部プラグインのインストーラが無いので、省く: {}",
                args[i + 1]
            );
            i += 2;
        } else {
            kept.push(args[i].clone());
            i += 1;
        }
    }
    kept
}

/// The pack step for the engine with the sha256 `sha` (its first 12 digits name the version). Its lazy files are the lines of pack.args,
/// read when the step runs (the offline page is one of them when it is there).
fn pack_step_for(sha: &str, external: bool) -> Step {
    Step::RunPack(
        vec![
            "node".into(),
            "app/scripts/pack-assets.mjs".into(),
            "--version".into(),
            sha[..12].into(),
        ],
        external,
    )
}

#[cfg(test)]
fn bundle_plan_steps(sha: &str, external: bool) -> Vec<Step> {
    let mut steps = if external { plugin_steps() } else { Vec::new() };
    steps.extend([seed_step(), pack_step_for(sha, external)]);
    steps
}

/// The bundle. The external plugins' wasm is in it only when their installers are there (external_present).
fn bundle() -> Result<(), String> {
    let external = external_present()?;
    if external {
        run_parallel(&plugin_steps())?;
    }
    run(&seed_step())?;
    let sha = sha256_hex(&format!("{OUT_APP_DIR}/web/engine.wasm"))?;
    run(&pack_step_for(&sha, external))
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

fn external() -> Result<(), String> {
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

/// Whether the external plugins' installers are in lift/out-app/external (`external` puts them there).
fn external_present() -> Result<bool, String> {
    external_in(&format!("{OUT_APP_DIR}/external"), &external_names()?)
}

/// Whether the installers `names` are in `dir`. None of them: false, and the bundle leaves the plugins out. Some of them, or a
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

/// The external plugins' wasms (#1337 OTT, #1336 Serum 2, #1338 Vital): build.sh reads the installers that `external` put in lift/out-app/external and writes
/// lift/out-app/plugins/<name>/vst-ext.wasm, the lazy files of the bundle (pack.args). The same builds as the work chain's.
/// The bundle runs them only when the installers are there (external_present).
fn plugin_steps() -> Vec<Step> {
    ["ott", "serum2", "vital"]
        .iter()
        .map(|name| {
            Step::Run(vec![
                "bash".into(),
                format!("{HARNESS_DIR}/web/mt1/plugin-worker/build.sh"),
                name.to_string(),
                format!("{OUT_APP_DIR}/external"),
                format!("{OUT_APP_DIR}/plugins/{name}"),
            ])
        })
        .collect()
}

fn aws_step(args: &[&str]) -> Step {
    let mut argv = vec!["aws".to_string()];
    argv.extend(args.iter().map(|arg| arg.to_string()));
    Step::Run(argv)
}

/// The `aws s3 sync` calls that upload the bundle: the Brotli files, then the raw files.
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
        aws_step(&["s3", "sync", &raw_dir, R2_BUCKET, "--cache-control", "no-cache"]),
    ]
}

/// The copy that makes the new bundle live. It is always the last step of upload(), after the bundle's files are up,
/// so the manifest never names a file that is not there yet.
fn upload_manifest_step() -> Step {
    let manifest_file = format!("{OUT_APP_DIR}/bundle/raw/fl-Oz/manifest.json");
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

/// Builds the exact R2 object key allowlist from a bundle `manifest.json` (plus both manifest keys).
fn manifest_r2_allowlist(manifest_json: &str) -> Result<BTreeSet<String>, String> {
    let mut keep = BTreeSet::new();
    keep.insert("manifest.json".to_string());
    keep.insert("fl-Oz/manifest.json".to_string());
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

/// Removes every object in `fl-web-assets` not referenced by the newly uploaded `manifest.json` (L-103).
fn prune_stale_r2_assets() -> Result<(), String> {
    let manifest_file = format!("{OUT_APP_DIR}/bundle/raw/fl-Oz/manifest.json");
    let text = fs::read_to_string(&manifest_file).map_err(|e| format!("{manifest_file}: {e}"))?;
    let keep = manifest_r2_allowlist(&text)?;
    let remote = list_r2_bucket_keys(R2_BUCKET_NAME)?;
    let stale = stale_r2_keys(&remote, &keep);
    if stale.is_empty() {
        eprintln!("fe-build: prune {R2_BUCKET}: 0 stale objects (kept {})", keep.len());
        return Ok(());
    }
    eprintln!(
        "fe-build: prune {R2_BUCKET}: deleting {} stale object(s), keeping {}",
        stale.len(),
        keep.len()
    );
    delete_r2_keys(R2_BUCKET_NAME, &stale)
}

fn upload_steps() -> Vec<Step> {
    let mut steps = upload_sync_steps();
    steps.push(upload_manifest_step());
    steps.push(Step::PruneR2Assets);
    steps
}

fn upload() -> Result<(), String> {
    for step in &upload_steps() {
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

fn extract_steps() -> Vec<Step> {
    let host = format!("{OUT_APP_DIR}/host");
    let installer = format!("{OUT_APP_DIR}/in.exe");
    vec![
        Step::Mkdir(vec![host.clone()]),
        aws_step(&["s3", "cp", INSTALLER, &installer]),
        Step::Run(vec![
            "node".into(),
            "app/scripts/extract-fl.mjs".into(),
            installer,
            host,
            "--dlls".into(),
            format!("{}/extract-dlls.tsv", plugins::OUT_DIR),
            "--seed".into(),
            format!("{}/vfs-seed-extract.tsv", plugins::OUT_DIR),
        ]),
    ]
}

fn extract() -> Result<(), String> {
    plugins::generate(false)?;
    for step in &extract_steps() {
        run(step)?;
    }
    Ok(())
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
        Some("upload") => upload(),
        Some("endpoint") => endpoint(),
        _ => {
            eprintln!("usage: fe-build engine | extract | external | tables | bundle | upload | endpoint");
            return ExitCode::from(2);
        }
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("fe-build: {message}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        bundle_plan_steps, engine_plan_lines, external_in, external_names, external_steps, extract_json_string_field,
        extract_steps, keep_lazies, manifest_r2_allowlist, percent_decode, plan, plugins, stage_lines, stale_r2_keys,
        upload_steps,
    };
    use std::fs;
    use std::path::{Path, PathBuf};

    const SHA: &str = "b440e13a623aa949ccce21db53566658425743bb2b21263bcf773d278396e043";
    const EMPTY: &[u8] = b"";

    /// A directory `.tmp-fe-build-<name>` in the repository root, removed when the test ends.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Scratch {
            let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../..")
                .join(format!(".tmp-fe-build-{name}"));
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
            ["plugins", "interp", "gen", "compile", "link", "wasm-opt", "hybrid"]
        );
    }

    /// The working directory is the repository root (the plans, ci/artifacts.lock and tools/ are read from there).
    fn at_root() {
        std::env::set_current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..")).expect("the repository root");
    }

    /// The plans of the engine, bundle, extract and external commands equal the texts recorded before the `--plan` flag was removed
    /// (tests/plan/*.txt). The engine's binary directory is written as `<bin>`. The upload plan is tested by upload_plan_matches_recorded_text.
    /// The bundle has two plans: with the external plugins' installers (bundle.txt) and without them (bundle-no-external.txt).
    #[test]
    fn plans_match_recorded_texts() {
        at_root();
        let dummies: Vec<String> = plugins::read_plugins_from("lift/crates/fe-build/tests/plugins")
            .expect("the dummy plugins")
            .into_iter()
            .map(|d| d.key)
            .collect();
        let engine = engine_plan_lines("<bin>", &dummies).expect("engine plan");
        assert_eq!(engine.join("\n") + "\n", include_str!("../tests/plan/engine.txt"));
        let bundle = bundle_plan_steps(SHA, true);
        assert_eq!(
            stage_lines("bundle", &bundle).join("\n") + "\n",
            include_str!("../tests/plan/bundle.txt")
        );
        let bundle = bundle_plan_steps(SHA, false);
        assert_eq!(
            stage_lines("bundle", &bundle).join("\n") + "\n",
            include_str!("../tests/plan/bundle-no-external.txt")
        );
        assert_eq!(
            stage_lines("extract", &extract_steps()).join("\n") + "\n",
            include_str!("../tests/plan/extract.txt")
        );
        assert_eq!(
            stage_lines("external", &external_steps().expect("external plan")).join("\n") + "\n",
            include_str!("../tests/plan/external.txt")
        );
    }

    #[test]
    fn external_lazy_files_are_left_out_without_their_installers() {
        let lazy = |v: &str| [String::from("--lazy-file"), v.to_string()];
        let args: Vec<String> = [
            lazy("lift/out-app/plugins/ott/vst-ext.wasm=plugins/ott.wasm"),
            lazy("lift/out-app/xmod/a.wasm=a.wasm"),
        ]
        .concat();
        assert_eq!(keep_lazies(&args, true), args);
        assert_eq!(
            keep_lazies(&args, false),
            lazy("lift/out-app/xmod/a.wasm=a.wasm").to_vec()
        );
    }

    #[test]
    fn external_absent_leaves_the_plugins_out() {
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

    #[test]
    fn upload_plan_matches_recorded_text() {
        assert_eq!(
            stage_lines("upload", &upload_steps()).join("\n") + "\n",
            include_str!("../tests/plan/upload.txt")
        );
    }

    #[test]
    fn percent_decode_handles_hash_and_spaces() {
        assert_eq!(
            percent_decode("fl-Oz/PL_TLO_05_With%20You_A_D%23m_Dry.7e6295fff198.ogg").expect("decode"),
            "fl-Oz/PL_TLO_05_With You_A_D#m_Dry.7e6295fff198.ogg"
        );
        assert!(percent_decode("bad%2").is_err());
        assert!(percent_decode("bad%ZZ").is_err());
    }

    #[test]
    fn manifest_allowlist_and_stale_prune_work() {
        let sample = r#"{
            "engine": { "wasm": { "url": "/assets/fl-Oz/engine.aaaa.wasm" } },
            "seedPack": { "url": "/assets/fl-Oz/seed.bbbb.flpack" },
            "dllPack": { "url": "/assets/fl-Oz/dll.cccc.flpack" },
            "lazy": [
                { "url": "/assets/fl-Oz/A%20D%23m.dddd.ogg" }
            ]
        }"#;
        let keep = manifest_r2_allowlist(sample).expect("allowlist");
        assert!(keep.contains("manifest.json"));
        assert!(keep.contains("fl-Oz/manifest.json"));
        assert!(keep.contains("fl-Oz/engine.aaaa.wasm"));
        assert!(keep.contains("fl-Oz/A D#m.dddd.ogg"));
        let remote = vec![
            "manifest.json".into(),
            "fl-Oz/engine.aaaa.wasm".into(),
            "fl-Oz/engine.old.wasm".into(),
            "fl-Oz/A D#m.dddd.ogg".into(),
            "fl-engine-ci-dead/old.wasm".into(),
        ];
        assert_eq!(
            stale_r2_keys(&remote, &keep),
            vec!["fl-Oz/engine.old.wasm", "fl-engine-ci-dead/old.wasm"]
        );
        assert!(manifest_r2_allowlist("{}").is_err());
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
}
