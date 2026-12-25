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

/// Issue #3047: exercise Win64 argument and vtable dispatch with the real GDI,
/// rasterizer, substitute font and stream decoder. Check pixels, text metrics,
/// COM references and non-fatal rejection of unsupported forms.
#[test]
fn modern_graphics_draws_on_dc_window_and_bitmap_surfaces() {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/ui_gfx_family_harness.c");
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let prefix = manifest.join(format!("../../../.tmp-ui-gfx-family-{}", std::process::id()));
    let bin_path = prefix.with_extension("bin");
    let decoder = prefix.with_extension("a");
    let _cleanup = TempFiles(vec![bin_path.clone(), decoder.clone()]);

    let rust = Command::new(std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()))
        .args(["--edition=2021", "--crate-type=staticlib", "-Copt-level=1"])
        .arg(manifest.join("../ss-rt-rust/src/lib.rs"))
        .arg("-o")
        .arg(&decoder)
        .output()
        .expect("compile the native stream decoder");
    assert!(
        rust.status.success(),
        "rustc: {}",
        String::from_utf8_lossy(&rust.stderr)
    );

    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-ffunction-sections",
        ])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&harness)
        .arg(runtime_dir.join("ss_gdc.c"))
        .arg(runtime_dir.join("ss_gdi.c"))
        .arg(runtime_dir.join("ss_raster.c"))
        .arg(runtime_dir.join("ss_gdiplus.c"))
        .arg(runtime_dir.join("ss_d2d.c"))
        .arg(runtime_dir.join("ss_wic.c"))
        .arg("-Wl,--gc-sections")
        .arg("-Wl,-u,ss_rt_img_decode")
        .arg(&decoder)
        .args(["-lm", "-ldl", "-lpthread"])
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the ui_gfx_family harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .arg(manifest.join("../../harness/seeds/os-fonts/LiberationSans-Regular.ttf"))
        .output()
        .expect("run the ui_gfx_family harness");
    assert!(
        run.status.success(),
        "ui_gfx_family harness failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
    let stdout = String::from_utf8_lossy(&run.stdout);
    assert!(stdout.contains("gdi+ ok"), "gdi+ checks did not finish:\n{stdout}");
    assert!(stdout.contains("d2d ok"), "d2d checks did not finish:\n{stdout}");
}
