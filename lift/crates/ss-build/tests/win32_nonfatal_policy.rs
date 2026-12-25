use std::env;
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

/// Issue #3046 (Type-B B2-4): a request that the Win32 or COM pages define as a failure is answered with that failure value and the last error,
/// and prints one "fle-warn: <api>: <why>" line for the first such request of each API (ss_warn_once, ss_env.c), instead of stopping the run.
/// The harness runs ss_env.c (environment block, computer name), ss_filedlg.c (SHGetFolderPathW/A), ss_winmm.c (MIDI and timer answers, acmMetrics), ss_crypt.c (CryptoAPI),
/// ss_vmap.c (VirtualQuery, VirtualProtect), ss_ole.c (COM initialization, CLSID strings, IMalloc-free requests), ss_oleaut.c (BSTR, VARIANT,
/// SAFEARRAY, GetErrorInfo) and ss_gdi.c (bitmaps, pens, brushes, DIB and icon requests with a NULL or unanswered argument, and the clip calls of a
/// DC whose target is refused) natively.
/// The run must exit with status 0 (a stop aborts it), and the warnings must come once per API, with the failure and the reason.
#[test]
fn undefined_win32_requests_return_their_failure_values_and_warn_once() {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let runtime_dir = manifest.join("../../runtime");
    let harness = manifest.join("tests/win32_nonfatal_policy_harness.c");
    let bin_path = env::temp_dir().join(format!("win32_nonfatal_policy_{}.bin", std::process::id()));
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
        .arg(runtime_dir.join("ss_env.c"))
        .arg(runtime_dir.join("ss_winmm.c"))
        .arg(runtime_dir.join("ss_crypt.c"))
        .arg(runtime_dir.join("ss_vmap.c"))
        .arg(runtime_dir.join("ss_ole.c"))
        .arg(runtime_dir.join("ss_oleaut.c"))
        .arg(runtime_dir.join("ss_gdi.c"))
        .arg(runtime_dir.join("ss_filedlg.c"))
        .arg(runtime_dir.join("ss_raster.c"))
        .arg("-lm")
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the Win32 non-fatal policy harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path)
        .output()
        .expect("run the Win32 non-fatal policy harness");
    let stdout = String::from_utf8_lossy(&run.stdout);
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success(),
        "the harness stopped the run (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        stdout,
        stderr,
    );
    assert!(
        stdout.contains("OK"),
        "the harness did not finish:\nstdout:\n{stdout}\nstderr:\n{stderr}"
    );

    let warns: Vec<&str> = stderr.lines().filter(|line| line.starts_with("fle-warn: ")).collect();
    for expected in [
        "fle-warn: midiOutGetDevCapsW: caps pointer is NULL: MMSYSERR_INVALPARAM",
        "fle-warn: midiInGetDevCapsW: device identifier above 32 bits names no device of this runtime: MMSYSERR_BADDEVICEID",
        "fle-warn: midiOutGetErrorTextW: the page gives no text for this error number: the default text \"Unknown error\" is returned (assumption)",
        "fle-warn: midiInOpen: phm is NULL: MMSYSERR_INVALPARAM",
        "fle-warn: timeEndPeriod: no matching timeBeginPeriod for this period: TIMERR_NOCANDO",
        "fle-warn: timeGetDevCaps: cbtc is not sizeof(TIMECAPS) = 8: TIMERR_NOCANDO",
        "fle-warn: acmMetrics: uMetric is not ACM_METRIC_MAX_SIZE_FORMAT (50): MMSYSERR_INVALPARAM (decision 0098)",
        "fle-warn: CryptAcquireContextA: phProv is NULL: ERROR_INVALID_PARAMETER",
        "fle-warn: CryptCreateHash: Algid is not CALG_MD5 (only MD5 is implemented): NTE_BAD_ALGID",
        "fle-warn: CryptHashData: pbData is NULL with a nonzero length: ERROR_INVALID_PARAMETER",
        "fle-warn: CryptGetHashParam: dwParam is none of HP_ALGID / HP_HASHSIZE / HP_HASHVAL: NTE_BAD_TYPE",
        "fle-warn: VirtualQuery: dwLength is smaller than MEMORY_BASIC_INFORMATION: ERROR_INVALID_PARAMETER",
        "fle-warn: VirtualProtect: flNewProtect is not one of the six protections modelled: ERROR_INVALID_PARAMETER",
        "fle-warn: CreateFileMappingW: hFile is INVALID_HANDLE_VALUE and the size is 0: the page gives no failure code: NULL, ERROR_INVALID_PARAMETER (assumption)",
        "fle-warn: GetEnvironmentVariableW: lpName is NULL: 0, ERROR_INVALID_PARAMETER (assumption)",
        "fle-warn: ExpandEnvironmentStringsW: lpSrc is NULL: 0, ERROR_INVALID_PARAMETER (assumption)",
        "fle-warn: SetEnvironmentVariableW: lpName is NULL: 0, ERROR_INVALID_PARAMETER (assumption)",
        "fle-warn: FreeEnvironmentStringsW: a pointer that GetEnvironmentStringsW did not return (or that was already freed): 0, ERROR_INVALID_PARAMETER (assumption)",
        "fle-warn: GetStartupInfoW: lpStartupInfo is NULL: the page's [out] structure is not given, nothing is written",
        "fle-warn: GetBitmapBits: the buffer is NULL: the page does not define it: 0, ERROR_INVALID_PARAMETER (assumption)",
        "fle-warn: SetBitmapBits: the handle is not a live bitmap of this runtime (NULL, deleted, a number never issued or another kind of handle): 0, ERROR_INVALID_HANDLE (assumption)",
        "fle-warn: UnrealizeObject: h is not a live object of this runtime (NULL, deleted, or a number never issued): 0, ERROR_INVALID_HANDLE (assumption)",
        "fle-warn: GetDIBits: lpvBits is NULL and biBitCount is not 0: the synthesized colour table of the page is not modelled: 0, ERROR_NOT_SUPPORTED",
        "fle-warn: SetDIBits: lpvBits or lpbmi is NULL: the page does not define it: 0, ERROR_INVALID_PARAMETER (assumption)",
        "fle-warn: GetIconInfo: piconinfo is NULL: the page does not define it: 0, ERROR_INVALID_PARAMETER (assumption)",
        "fle-warn: SelectObject: hdc or h is NULL: the page names NULL for an error and no code: NULL (assumption)",
        "fle-warn: CreatePenIndirect: plpen is NULL: the page does not define it: NULL, ERROR_INVALID_PARAMETER (assumption)",
        "fle-warn: CreateBrushIndirect: plbrush is NULL: the page does not define it: NULL, ERROR_INVALID_PARAMETER (assumption)",
        "fle-warn: CreateHalftonePalette: hdc is not a live DC of this runtime (NULL, deleted, a number never issued or another kind of handle): NULL, ERROR_INVALID_HANDLE (assumption)",
        "fle-warn: DeleteDC: hdc is not a DC of this runtime (a number never issued or another kind of handle): 0, ERROR_INVALID_HANDLE (assumption)",
        "fle-warn: CreatePen: iStyle is 7: only PS_SOLID to PS_INSIDEFRAME (0 to 6) are answered: NULL, ERROR_NOT_SUPPORTED",
        "fle-warn: CreateSolidBrush: color has a high-order byte other than 0 and 2 (PALETTEINDEX needs a palette): NULL, ERROR_NOT_SUPPORTED",
        "fle-warn: SetTextColor: hdc is not a live DC of this runtime (NULL, deleted, a number never issued or another kind of handle): ERROR_INVALID_HANDLE (assumption)",
        "fle-warn: SelectPalette: hdc is not a live DC of this runtime (NULL, deleted, a number never issued or another kind of handle): ERROR_INVALID_HANDLE (assumption)",
        "fle-warn: CreateCompatibleBitmap: hdc is not a live DC of this runtime (NULL, deleted, a number never issued or another kind of handle): NULL, ERROR_INVALID_HANDLE (assumption)",
        "fle-warn: ExtSelectClipRgn: no window table is linked: the screen DC has no surface",
        "fle-warn: IntersectClipRect: no window table is linked: the screen DC has no surface",
        "fle-warn: ExcludeClipRect: no window table is linked: the screen DC has no surface",
    ] {
        assert!(
            warns.contains(&expected),
            "missing warning line {expected:?}:\nstderr:\n{stderr}"
        );
    }
    for prefix in [
        "fle-warn: GetComputerNameExW: NameType 2 (a DNS domain or a fully qualified name)",
        "fle-warn: SHGetFolderPathW: csidl 0x7f is not answered",
        "fle-warn: CoInitialize: pvReserved is not NULL",
        "fle-warn: SHGetSpecialFolderLocation: hwnd is not NULL",
        "fle-warn: ILCreateFromPathW: pszPath is NULL",
        "fle-warn: IsEqualGUID: NULL argument",
        "fle-warn: StringFromCLSID: NULL argument",
        "fle-warn: CLSIDFromString: a string that does not start with '{' is a ProgID",
        "fle-warn: CoCreateInstance: rclsid is NULL",
        "fle-warn: SHChangeNotifyRegister: cEntries is not 1",
        "fle-warn: SysReAllocStringLen: pbstr is NULL",
        "fle-warn: VariantInit: pvarg is NULL",
        "fle-warn: VariantCopy: dest equals src",
        "fle-warn: GetErrorInfo: dwReserved is not zero",
        "fle-warn: SafeArrayGetElemsize: psa is NULL",
        "fle-warn: SafeArrayCreate: VT_RECORD arrays need IRecordInfo",
        "fle-warn: VariantCopyInd: a by-reference VARIANT with a NULL pointer",
        "fle-warn: SafeArrayGetElement: an element VARIANT of the safe array cannot be copied",
        "fle-warn: OpenFileMappingW: lpName is NULL",
    ] {
        assert!(
            warns.iter().any(|line| line.starts_with(prefix)),
            "missing warning line starting with {prefix:?}:\nstderr:\n{stderr}"
        );
    }

    let repeated = warns
        .iter()
        .filter(|line| line.starts_with("fle-warn: timeEndPeriod:"))
        .count();
    assert_eq!(
        repeated, 1,
        "the second unmatched timeEndPeriod must not print again:\nstderr:\n{stderr}"
    );
    for api in ["BitBlt", "StretchBlt", "StretchDIBits", "PatBlt"] {
        let prefix = format!("fle-warn: {api}:");
        let expected = format!("{prefix} unknown ternary raster-operation code: ERROR_INVALID_PARAMETER");
        let warnings: Vec<_> = warns.iter().copied().filter(|line| line.starts_with(&prefix)).collect();
        assert_eq!(
            warnings,
            [expected.as_str()],
            "expected one ROP warning for {api}:\nstderr:\n{stderr}"
        );
    }
    assert!(
        !stderr.lines().any(|line| line.starts_with("fle: ")),
        "a request that the pages define as a failure must not stop the run:\nstderr:\n{stderr}"
    );
}
