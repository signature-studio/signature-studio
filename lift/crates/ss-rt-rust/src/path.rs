//! Memory-safe Win32 UTF-16 path normalization, Windows reserved device-name validation,
//! and iterative O(N*M) wildcard matching for `lift/runtime/ss_vfs.c`.
//!
//! Eliminates:
//! - Exponential-time recursive backtracking (`glob()` in `ss_vfs.c`) that can stack-overflow
//!   or hang on multi-wildcard patterns like `*a*a*a*a*a*b`.
//! - Manual raw pointer/bounds arithmetic in Win32 path component parsing & `..` traversal.

use crate::abi::w_fold;

pub const MAX_COMPONENT: usize = 255;

#[inline]
const fn is_sep(c: u16) -> bool {
    c == b'\\' as u16 || c == b'/' as u16
}

/// Returns `true` if `c` is a Windows reserved DOS device name (`CON`, `PRN`, `AUX`, `NUL`,
/// `COM1`..`COM9`, `LPT1`..`LPT9`, including Windows' superscript digits `¹`/`²`/`³` `U+00B9`/`B2`/`B3`),
/// stripping any extension after `.` and trailing spaces before `.` (per MSDN "Naming Files, Paths, and Namespaces").
pub fn is_windows_device_name(c: &[u16]) -> bool {
    let mut n = 0usize;
    while n < c.len() && c[n] != b'.' as u16 {
        n += 1;
    }
    while n > 0 && c[n - 1] == b' ' as u16 {
        n -= 1;
    }
    if n != 3 && n != 4 {
        return false;
    }
    let mut b = [0u8; 4];
    for i in 0..n {
        let raw = c[i];
        let f = w_fold(raw);
        if i == 3 && matches!(raw, 0x00B9 | 0x00B2 | 0x00B3) {
            b[i] = b'1';
        } else if f > 0x7f {
            return false;
        } else {
            let ch = f as u8;
            b[i] = if ch.is_ascii_lowercase() { ch - 32 } else { ch };
        }
    }
    if n == 3 {
        matches!(&b[..3], b"CON" | b"PRN" | b"AUX" | b"NUL")
    } else {
        matches!(&b[..3], b"COM" | b"LPT") && (b'1'..=b'9').contains(&b[3])
    }
}

/// Validates one Win32 path component. Returns `(is_bad, has_wild)`.
/// Preserves valid UTF-16 surrogate pairs and non-ASCII Unicode code units verbatim.
pub fn validate_component(c: &[u16], wild_ok: bool) -> (bool, bool) {
    if c.is_empty() || c.len() > MAX_COMPONENT {
        return (true, false);
    }
    let mut wild = false;
    for &ch in c {
        if ch < 32
            || matches!(
                ch,
                0x3C /* < */ | 0x3E /* > */ | 0x22 /* " */ | 0x7C /* | */ | 0x3A /* : */
            )
        {
            return (true, wild);
        }
        if ch == b'*' as u16 || ch == b'?' as u16 {
            if !wild_ok {
                return (true, wild);
            }
            wild = true;
        }
    }
    let last = c[c.len() - 1];
    if last == b' ' as u16 || last == b'.' as u16 || is_windows_device_name(c) {
        return (true, wild);
    }
    (false, wild)
}

/// Iterative O(N*M) two-pointer Win32 wildcard matcher (`*` matches 0+ units, `?` matches 1 unit,
/// ASCII case-folded; non-ASCII / surrogate pairs compared exact). Zero recursion, zero heap allocation.
pub fn wild_match(pat: &[u16], name: &[u16]) -> bool {
    let (mut pi, mut si) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_si = 0usize;

    while si < name.len() {
        if pi < pat.len() && pat[pi] == b'*' as u16 {
            while pi < pat.len() && pat[pi] == b'*' as u16 {
                pi += 1;
            }
            if pi == pat.len() {
                return true;
            }
            star_pi = Some(pi);
            star_si = si;
        } else if pi < pat.len() && (pat[pi] == b'?' as u16 || w_fold(pat[pi]) == w_fold(name[si])) {
            pi += 1;
            si += 1;
        } else if let Some(sp) = star_pi {
            star_si += 1;
            si = star_si;
            pi = sp;
        } else {
            return false;
        }
    }
    while pi < pat.len() && pat[pi] == b'*' as u16 {
        pi += 1;
    }
    pi == pat.len()
}

/// C-ABI UTF-16 slice descriptor shared with `lift/runtime/ss_vfs.c`.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct FleRtWSlice {
    pub ptr: *const u16,
    pub len: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub enum PathError {
    InvalidName,
    TooManyComponents,
    /// A UNC path (`\\server\share`, `\\?\UNC\server\share`): the network is not part of the volume (ERROR_BAD_NETPATH, 53).
    BadNetPath,
}

/// `s` starts with `UNC\` (case-folded), the part after the `\\?\` prefix of a UNC path.
fn is_verbatim_unc(s: &[u16]) -> bool {
    s.len() >= 4
        && w_fold(s[0]) == b'u' as u16
        && w_fold(s[1]) == b'n' as u16
        && w_fold(s[2]) == b'c' as u16
        && is_sep(s[3])
}

/// Pure-Rust Win32 path normalizer operating on slices pointing into `s` or `cwd`.
/// `wild`: `0` = wildcards forbidden; `1` = allowed in last component only; `2` = allowed in any component.
/// A drive-relative path (`C:name`, or `C:` alone) is relative to the current folder `cwd` of the volume, and a
/// UNC path fails with `PathError::BadNetPath`.
/// Returns `(out_len, trailing_sep, has_wild)` or `PathError`.
pub fn parse_path_slices(
    s: &[u16],
    wild: i32,
    cwd: &[FleRtWSlice],
    out: &mut [FleRtWSlice],
) -> Result<(usize, bool, bool), PathError> {
    if s.is_empty() {
        return Err(PathError::InvalidName);
    }
    let mut n = 0usize;
    let mut i = 0usize;

    // Optional `\\?\C:\...` extended-length prefix (only `\\?\X:` is accepted; `\\.\` or non-drive is invalid)
    if s.len() >= 4 && is_sep(s[0]) && is_sep(s[1]) && (s[2] == b'?' as u16 || s[2] == b'.' as u16) && is_sep(s[3]) {
        if s.len() >= 6 && s[2] == b'?' as u16 && s[5] == b':' as u16 {
            i = 4;
        } else if s.len() >= 8 && s[2] == b'?' as u16 && is_verbatim_unc(&s[4..]) {
            return Err(PathError::BadNetPath);
        } else {
            return Err(PathError::InvalidName);
        }
    } else if s.len() >= 2 && is_sep(s[0]) && is_sep(s[1]) {
        return Err(PathError::BadNetPath);
    }

    let relative = if s.len() - i >= 2 && s[i + 1] == b':' as u16 {
        if w_fold(s[i]) != b'c' as u16 {
            return Err(PathError::InvalidName);
        }
        i += 2;
        i >= s.len() || !is_sep(s[i])
    } else {
        !(i < s.len() && is_sep(s[i]))
    };
    if relative {
        // Relative path, or drive-relative path: seed with CWD components
        for &c in cwd {
            if n >= out.len() {
                return Err(PathError::TooManyComponents);
            }
            out[n] = c;
            n += 1;
        }
    }

    let trail = is_sep(s[s.len() - 1]);
    let mut has_wild = false;
    let mut bad = false;

    while i < s.len() {
        let mut j = i;
        while j < s.len() && !is_sep(s[j]) {
            j += 1;
        }
        let cl = j - i;
        if cl > 0 {
            let comp = &s[i..j];
            if cl == 1 && comp[0] == b'.' as u16 {
                // Current directory segment
            } else if cl == 2 && comp[0] == b'.' as u16 && comp[1] == b'.' as u16 {
                n = n.saturating_sub(1);
            } else {
                let wild_ok = wild == 2 || (wild == 1 && j == s.len());
                let (comp_bad, comp_wild) = validate_component(comp, wild_ok);
                if comp_bad {
                    bad = true;
                }
                if comp_wild {
                    has_wild = true;
                }
                if n >= out.len() {
                    return Err(PathError::TooManyComponents);
                }
                out[n] = FleRtWSlice {
                    ptr: comp.as_ptr(),
                    len: cl,
                };
                n += 1;
            }
        }
        i = j + 1;
    }

    if bad {
        return Err(PathError::InvalidName);
    }
    Ok((n, trail, has_wild))
}

/// C ABI entry point called by `ss_vfs.c:parse_units`.
/// Returns `0` on success, `1` for invalid Win32 name (`ERROR_INVALID_NAME`), `2` for a UNC path (`ERROR_BAD_NETPATH`, 53), `-1` for component limit overflow.
///
/// # Safety
/// Non-null pointer arguments must be valid for reads/writes of their stated lengths (`s`/`len`,
/// `cwd`/`cwd_n`, `out`/`out_cap`) and scalar out-pointers (`out_n`, `out_trail`, `out_wild`).
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn ss_rt_path_parse(
    s: *const u16,
    len: usize,
    wild: i32,
    cwd: *const FleRtWSlice,
    cwd_n: usize,
    out: *mut FleRtWSlice,
    out_cap: usize,
    out_n: *mut usize,
    out_trail: *mut i32,
    out_wild: *mut i32,
) -> i32 {
    if !out_n.is_null() {
        *out_n = 0;
    }
    if !out_trail.is_null() {
        *out_trail = 0;
    }
    if !out_wild.is_null() {
        *out_wild = 0;
    }
    if s.is_null() || len == 0 || out.is_null() {
        return 1;
    }
    let s_slice = core::slice::from_raw_parts(s, len);
    let cwd_slice = if cwd.is_null() || cwd_n == 0 {
        &[]
    } else {
        core::slice::from_raw_parts(cwd, cwd_n)
    };
    let out_slice = core::slice::from_raw_parts_mut(out, out_cap);
    match parse_path_slices(s_slice, wild, cwd_slice, out_slice) {
        Ok((n, trail, has_wild)) => {
            if !out_n.is_null() {
                *out_n = n;
            }
            if !out_trail.is_null() {
                *out_trail = if trail { 1 } else { 0 };
            }
            if !out_wild.is_null() {
                *out_wild = if has_wild { 1 } else { 0 };
            }
            0
        }
        Err(PathError::InvalidName) => 1,
        Err(PathError::BadNetPath) => 2,
        Err(PathError::TooManyComponents) => -1,
    }
}

/// C ABI entry point called by `ss_vfs.c` host-side component validation.
///
/// # Safety
/// If `c` is non-null and `cl > 0`, `c` must point to `cl` readable `u16` elements.
#[no_mangle]
pub unsafe extern "C" fn ss_rt_is_windows_device(c: *const u16, cl: usize) -> i32 {
    if c.is_null() || cl == 0 {
        return 0;
    }
    if is_windows_device_name(core::slice::from_raw_parts(c, cl)) {
        1
    } else {
        0
    }
}

/// C ABI entry point called by `ss_vfs.c` directory enumeration (`FindFirstFileW`/`ExW`).
///
/// # Safety
/// Non-null `pat`/`name` pointers must be valid for `plen`/`nlen` readable `u16` elements respectively.
#[no_mangle]
pub unsafe extern "C" fn ss_rt_wild_match(pat: *const u16, plen: usize, name: *const u16, nlen: usize) -> i32 {
    let p = if pat.is_null() || plen == 0 {
        &[]
    } else {
        core::slice::from_raw_parts(pat, plen)
    };
    let s = if name.is_null() || nlen == 0 {
        &[]
    } else {
        core::slice::from_raw_parts(name, nlen)
    };
    if wild_match(p, s) {
        1
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;
    use alloc::vec::Vec;

    fn w(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn parse_str(path: &str, wild: i32, cwd_parts: &[&str]) -> Result<(Vec<String>, bool, bool), PathError> {
        let s = w(path);
        let cwd_bufs: Vec<Vec<u16>> = cwd_parts.iter().map(|c| w(c)).collect();
        let cwd_slices: Vec<FleRtWSlice> = cwd_bufs
            .iter()
            .map(|b| FleRtWSlice {
                ptr: b.as_ptr(),
                len: b.len(),
            })
            .collect();
        let mut out = vec![
            FleRtWSlice {
                ptr: core::ptr::null(),
                len: 0
            };
            640
        ];
        let (n, trail, has_wild) = parse_path_slices(&s, wild, &cwd_slices, &mut out)?;
        let comps = (0..n)
            .map(|i| {
                let sl = unsafe { core::slice::from_raw_parts(out[i].ptr, out[i].len) };
                String::from_utf16_lossy(sl)
            })
            .collect();
        Ok((comps, trail, has_wild))
    }

    #[test]
    fn normalizes_absolute_mixed_slashes_and_dot_dot_traversal() {
        let (c, trail, wild) = parse_str(r"C:\Users\user\..\Shared/./Audio\..\Projects\song.flp", 0, &[]).unwrap();
        assert_eq!(c, vec!["Users", "Shared", "Projects", "song.flp"]);
        assert!(!trail);
        assert!(!wild);

        // `..` beyond root clamps safely at C:\
        let (c, trail, _) = parse_str(r"C:\..\..\..\..\Windows\System32\", 0, &[]).unwrap();
        assert_eq!(c, vec!["Windows", "System32"]);
        assert!(trail);
    }

    #[test]
    fn normalizes_relative_path_with_cwd_and_dot_dot() {
        let (c, _, _) = parse_str(r"..\Packs\Drums\kick.wav", 0, &["Program Files", "FL Studio", "Data"]).unwrap();
        assert_eq!(c, vec!["Program Files", "FL Studio", "Packs", "Drums", "kick.wav"]);
    }

    #[test]
    fn handles_extended_prefix_and_rejects_bad_drives_or_unc() {
        let (c, _, _) = parse_str(r"\\?\C:\Users\user\test.flp", 0, &[]).unwrap();
        assert_eq!(c, vec!["Users", "user", "test.flp"]);

        assert_eq!(parse_str(r"D:\foo.txt", 0, &[]), Err(PathError::InvalidName));
        assert_eq!(parse_str(r"\\.\PhysicalDrive0", 0, &[]), Err(PathError::InvalidName));
        assert_eq!(parse_str(r"\\?\Volume{x}\a", 0, &[]), Err(PathError::InvalidName));
        assert_eq!(parse_str("", 0, &[]), Err(PathError::InvalidName));
    }

    #[test]
    fn drive_relative_paths_start_at_the_current_folder() {
        let (c, trail, _) = parse_str(r"C:relative_no_slash", 0, &["Program Files"]).unwrap();
        assert_eq!(c, vec!["Program Files", "relative_no_slash"]);
        assert!(!trail);
        let (c, _, _) = parse_str(r"C:name\..\other", 0, &["Program Files", "FL Studio"]).unwrap();
        assert_eq!(c, vec!["Program Files", "FL Studio", "other"]);
        let (c, trail, _) = parse_str("C:", 0, &["Program Files"]).unwrap();
        assert_eq!(c, vec!["Program Files"]);
        assert!(!trail);
        // An absolute path of the same drive does not take the current folder
        let (c, _, _) = parse_str("c:/Dir//x/../y.txt", 0, &["Program Files"]).unwrap();
        assert_eq!(c, vec!["Dir", "y.txt"]);
    }

    #[test]
    fn unc_paths_fail_with_bad_netpath() {
        for unc in [
            r"\\server\share\file",
            "//server/share/file",
            r"\\server",
            r"\\?\UNC\server\share\file",
            r"\\?\unc\server\share",
        ] {
            assert_eq!(
                parse_str(unc, 0, &[]),
                Err(PathError::BadNetPath),
                "expected BadNetPath for {unc:?}"
            );
        }
    }

    #[test]
    fn abi_answers_2_for_a_unc_path() {
        let s = w(r"\\server\share\file");
        let mut out = [FleRtWSlice {
            ptr: core::ptr::null(),
            len: 0,
        }; 4];
        let (mut n, mut trail, mut wild) = (0usize, 0i32, 0i32);
        let rc = unsafe {
            ss_rt_path_parse(
                s.as_ptr(),
                s.len(),
                0,
                core::ptr::null(),
                0,
                out.as_mut_ptr(),
                out.len(),
                &mut n,
                &mut trail,
                &mut wild,
            )
        };
        assert_eq!(rc, 2);
    }

    #[test]
    fn preserves_utf16_surrogate_pairs_and_cjk_exact() {
        // Contains astral-plane emoji (surrogate pair U+D83C U+DFB5 = 🎵) + Japanese kanji
        let path = "C:\\Users\\user\\音楽_🎵_トラック\\曲名🎹.flp";
        let s = w(path);
        let mut out = vec![
            FleRtWSlice {
                ptr: core::ptr::null(),
                len: 0
            };
            32
        ];
        let (n, trail, wild) = parse_path_slices(&s, 0, &[], &mut out).unwrap();
        assert_eq!(n, 4);
        assert!(!trail);
        assert!(!wild);
        let last = unsafe { core::slice::from_raw_parts(out[3].ptr, out[3].len) };
        assert_eq!(last, &w("曲名🎹.flp")[..]);
        // Exact surrogate code units preserved without corruption
        assert!(last.contains(&0xD83C));
        assert!(last.contains(&0xDFB9));
    }

    #[test]
    fn rejects_reserved_windows_devices_and_bad_component_chars() {
        for bad in [
            r"C:\CON",
            r"C:\con.txt",
            r"C:\PRN .wav",
            r"C:\AUX.flp",
            r"C:\nul",
            r"C:\COM1",
            r"C:\lpt9.dat",
            "C:\\COM\u{00B2}.txt", // superscript 2
            "C:\\LPT\u{00B3}",     // superscript 3
            r"C:\Users\trailing ",
            r"C:\Users\trailing.",
            r"C:\Users\a<b",
            r"C:\Users\a|b",
            r"C:\Users\bad:stream\file.txt",
            "C:\\Users\\ctrl\x07char",
        ] {
            assert_eq!(
                parse_str(bad, 0, &[]),
                Err(PathError::InvalidName),
                "expected InvalidName for {bad:?}"
            );
        }
        // 255-unit component succeeds; 256-unit component fails
        let ok255 = format!(r"C:\{}", "a".repeat(255));
        assert!(parse_str(&ok255, 0, &[]).is_ok());
        let bad256 = format!(r"C:\{}", "a".repeat(256));
        assert_eq!(parse_str(&bad256, 0, &[]), Err(PathError::InvalidName));
    }

    #[test]
    fn wildcard_modes_and_overflow_protection() {
        // wild = 0 rejects * and ?
        assert_eq!(parse_str(r"C:\Dir\*.flp", 0, &[]), Err(PathError::InvalidName));
        // wild = 1 allows in last component only
        let (c, _, has_wild) = parse_str(r"C:\Dir\*.flp", 1, &[]).unwrap();
        assert_eq!(c, vec!["Dir", "*.flp"]);
        assert!(has_wild);
        assert_eq!(parse_str(r"C:\D*r\file.flp", 1, &[]), Err(PathError::InvalidName));
        // wild = 2 allows in any component (GetFullPathNameW)
        let (c, _, has_wild) = parse_str(r"C:\D*r\?.flp", 2, &[]).unwrap();
        assert_eq!(c, vec!["D*r", "?.flp"]);
        assert!(has_wild);
        // Component capacity overflow returns TooManyComponents
        let s = w(r"C:\a\b\c\d");
        let mut tiny = [FleRtWSlice {
            ptr: core::ptr::null(),
            len: 0,
        }; 3];
        assert_eq!(
            parse_path_slices(&s, 0, &[], &mut tiny),
            Err(PathError::TooManyComponents)
        );
    }

    #[test]
    fn wildcard_matcher_case_insensitive_surrogates_and_redos_resistant() {
        assert!(wild_match(&w("*.FLP"), &w("Serina1.flp")));
        assert!(wild_match(&w("track_??.wav"), &w("TRACK_01.WAV")));
        assert!(!wild_match(&w("track_??.wav"), &w("track_1.wav")));
        assert!(wild_match(&w("*🎵*"), &w("lead_🎵_v2.fst")));
        assert!(!wild_match(&w("a?c"), &w("a🎵c"))); // surrogate pair is 2 UTF-16 code units
        assert!(wild_match(&w("a??c"), &w("a🎵c")));
        assert!(wild_match(&w("***"), &w("")));
        assert!(!wild_match(&w("?"), &w("")));

        // Exponential ReDoS torture pattern that hung recursive C `glob()` — finishes instantaneously in O(N*M)
        let evil_pat = w("*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b");
        let evil_str = w(&"a".repeat(200));
        assert!(!wild_match(&evil_pat, &evil_str));
        let mut match_str = "a".repeat(200);
        match_str.push('b');
        assert!(wild_match(&evil_pat, &w(&match_str)));
    }

    #[test]
    fn non_device_lookalikes_lone_surrogates_and_long_paths() {
        // Lookalikes that are NOT Windows reserved device names must pass
        for ok in [
            r"C:\COM0",
            r"C:\LPT0.txt",
            r"C:\CON2",
            r"C:\NULX.wav",
            r"C:\mycon.txt",
            r"C:\a...b",
            r"C:\ leading_space",
        ] {
            assert!(parse_str(ok, 0, &[]).is_ok(), "expected Ok for {ok:?}");
        }
        // Repeated slashes & deeply nested 100-level valid path
        let deep = format!(
            "C:\\\\{}",
            (0..100).map(|i| format!("d{i}")).collect::<Vec<_>>().join("///")
        );
        let (c, trail, _) = parse_str(&deep, 0, &[]).unwrap();
        assert_eq!(c.len(), 100);
        assert!(!trail);

        // Lone UTF-16 surrogate code unit (unpaired 0xD800) preserved verbatim without panic
        let raw_lone: Vec<u16> = vec![b'C' as u16, b':' as u16, b'\\' as u16, 0xD800, b'x' as u16];
        let mut out = vec![
            FleRtWSlice {
                ptr: core::ptr::null(),
                len: 0
            };
            8
        ];
        let (n, _, _) = parse_path_slices(&raw_lone, 0, &[], &mut out).unwrap();
        assert_eq!(n, 1);
        let seg = unsafe { core::slice::from_raw_parts(out[0].ptr, out[0].len) };
        assert_eq!(seg, &[0xD800, b'x' as u16]);
    }
}
