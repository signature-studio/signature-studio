//! Memory-safe PE32+ Resource Tree Parser, Delphi DFM Stream Patcher,
//! and 1/4/8/24/32-bpp DIB Cursor RGBA Decoder.
//!
//! Complete drop-in replacement for `lift/runtime/ss_res.c` (956 lines of manual C):
//! - Eliminates all `u32` offset wraparounds in PE `.rsrc` directory traversal via `checked_add`/`checked_mul`.
//! - Fixes the out-of-bounds palette read before size validation in `ss_cursor_picture`.
//! - Eliminates fixed stack buffers (`pat[512]`, `ins[256]`) and unsynchronized `dfm_copy_va`
//!   initialization in the Delphi `TFRUITYLOOPSMAINFORM` DFM patcher (`ManageFilesMenu`, Issue #1521).

use alloc::vec::Vec;
#[cfg(not(test))]
use core::fmt::Write as _;

use crate::abi::w_fold;
#[cfg(not(test))]
use crate::abi::{ByteFmt, SS_EXE_HANDLE};

pub const SS_ERROR_RESOURCE_DATA_NOT_FOUND: u32 = 1812;
pub const SS_ERROR_RESOURCE_TYPE_NOT_FOUND: u32 = 1813;
pub const SS_ERROR_RESOURCE_NAME_NOT_FOUND: u32 = 1814;
pub const SS_ERROR_RESOURCE_LANG_NOT_FOUND: u32 = 1815;

pub const RES_NAME_MAX: usize = 256;
pub const RT_CURSOR_ID: u32 = 1;
pub const RT_ICON_ID: u32 = 3;
pub const RT_STRING_ID: u32 = 6;
pub const RT_GROUP_CURSOR_ID: u32 = 12;
pub const RT_GROUP_ICON_ID: u32 = 14;
pub const RT_VERSION_ID: u32 = 16;
pub const RES_ID_MAX: u32 = 0xFFFF;
pub const LOADSTR_ID_MAX: u32 = 0xFFFF;

pub const SS_LI_MODULE_FIRST: u32 = 32762;
pub const SS_LI_MODULE_LAST: u32 = 32767;
pub const SS_LI_MODULE_HANDLE_BASE: u64 = 0x7FDA_0000;
pub const SS_LI_REALMOD_STRIDE: u64 = 0x0000_0800;
pub const SS_LI_NAMED_FIRST: u32 = 0x100;
pub const SS_LI_NAMED_MAX: u32 = 0x100;
pub const SS_CURSOR_PIC_MAX: usize = 256;

#[cfg(not(test))]
const DFM_MAIN_RVA: u64 = 0x174_5f88;
#[cfg(not(test))]
const DFM_MAIN_SIZE: u32 = 150_246;
const MANAGE_FILES_TAG: u16 = 0x4d46;

/// C-ABI `ss_cursor_pic` matching `lift/runtime/ss_cursor.h` identically on wasm32 and x86_64.
#[repr(C)]
pub struct FleCursorPic {
    pub width: u32,
    pub height: u32,
    pub hot_x: u32,
    pub hot_y: u32,
    pub cursor_id: u32,
    pub named: u32,
    pub ordinal: u32,
    pub invert: u32,
    pub alpha: u32,
    pub transparent: u32,
    pub opaque: u32,
    pub name: [u8; 64],
    pub rgba: *const u8,
    pub raw: *const u8,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ResKey {
    Id(u32),
    Name(Vec<u16>),
}

/// Parses an `LPCWSTR` / `MAKEINTRESOURCE` value (with string units already read when `raw >> 16 != 0`).
pub fn parse_res_key(raw: u64, units: Option<Vec<u16>>) -> Result<ResKey, &'static str> {
    if (raw >> 16) == 0 {
        return Ok(ResKey::Id(raw as u32));
    }
    let name = units.unwrap_or_default();
    if name.first() == Some(&(b'#' as u16)) {
        if name.len() == 1 {
            return Err("\"#\" without digits as a resource name or type is not defined");
        }
        let mut n = 0u32;
        for &u in &name[1..] {
            if u < b'0' as u16 || u > b'9' as u16 {
                return Err("resource name or type \"#...\" is not a decimal number (not defined)");
            }
            n = n
                .checked_mul(10)
                .and_then(|v| v.checked_add((u - b'0' as u16) as u32))
                .unwrap_or(u32::MAX);
            if n > RES_ID_MAX {
                return Err("resource name or type \"#<number>\" above 65535 is not defined");
            }
        }
        return Ok(ResKey::Id(n));
    }
    Ok(ResKey::Name(name))
}

/// The UTF-16 units of an ANSI resource name (FindResourceA). Only ASCII is converted: the code page of an ANSI name is not
/// modelled, so a byte of 0x80 or more is an error and the run stops.
pub fn ansi_name_units(bytes: &[u8]) -> Result<Vec<u16>, &'static str> {
    if bytes.iter().any(|&b| b >= 0x80) {
        return Err("ANSI resource name with a byte of 0x80 or more (the code page of the name is not modelled)");
    }
    Ok(bytes.iter().map(|&b| b as u16).collect())
}

/// The key of an ANSI resource type or name (FindResourceA): `raw` is MAKEINTRESOURCE or the address of a NUL-terminated ANSI string, whose bytes
/// `byte_at` reads (the guest memory in the runtime, a buffer in the tests). The string is read up to its NUL, and at most RES_NAME_MAX bytes.
pub fn ansi_res_key(raw: u64, byte_at: impl Fn(u64) -> u8) -> Result<ResKey, &'static str> {
    if (raw >> 16) == 0 {
        return parse_res_key(raw, None);
    }
    let mut bytes = Vec::new();
    loop {
        let b = byte_at(raw.wrapping_add(bytes.len() as u64));
        if b == 0 {
            break;
        }
        if bytes.len() >= RES_NAME_MAX {
            return Err("ANSI string longer than the supported limit");
        }
        bytes.push(b);
    }
    parse_res_key(raw, Some(ansi_name_units(&bytes)?))
}

/// Pure-Rust Delphi DFM binary stream patcher (`Issue #1521`: injects `ManageFilesMenu` after `RevAutoSaveMenu`).
pub fn patch_main_dfm(src: &[u8]) -> Result<Vec<u8>, &'static str> {
    fn find_bytes(s: &[u8], from: usize, pat: &[u8]) -> Option<usize> {
        if pat.is_empty() || from > s.len() || s.len() - from < pat.len() {
            return None;
        }
        s[from..].windows(pat.len()).position(|w| w == pat).map(|p| from + p)
    }

    fn push_pstr(buf: &mut Vec<u8>, s: &str) {
        buf.push(s.len() as u8);
        buf.extend_from_slice(s.as_bytes());
    }

    fn find_object(s: &[u8], from: usize, cls: &str, name: &str) -> Option<usize> {
        let mut pat = Vec::with_capacity(2 + cls.len() + name.len());
        push_pstr(&mut pat, cls);
        push_pstr(&mut pat, name);
        find_bytes(s, from, &pat)
    }

    if src.len() < 4 || &src[..4] != b"TPF0" {
        return Err("the main form's DFM does not start with TPF0 (the copy is not made)");
    }
    let rev = find_object(src, 4, "TQuickMenuItem", "RevAutoSaveMenu")
        .ok_or("the main form's DFM has no RevAutoSaveMenu item (the copy is not made)")?;
    let at = find_object(src, rev + 1, "TQuickMenuItem", "N91").ok_or(
        "the item after RevAutoSaveMenu is not the separator N91 at the expected place (the copy is not made)",
    )?;
    if at < 3 || src[at - 1] != 0 || src[at - 2] != 0 || src[at - 3] != 0 {
        return Err(
            "the item after RevAutoSaveMenu is not the separator N91 at the expected place (the copy is not made)",
        );
    }

    let mut ins = Vec::with_capacity(128);
    push_pstr(&mut ins, "TQuickMenuItem");
    push_pstr(&mut ins, "ManageFilesMenu");
    push_pstr(&mut ins, "Caption");
    ins.push(0x06);
    push_pstr(&mut ins, "Manage files");
    push_pstr(&mut ins, "Flags");
    ins.push(0x0b);
    ins.push(0x00);
    push_pstr(&mut ins, "OnClick");
    ins.push(0x07);
    push_pstr(&mut ins, "FileMenuClick");
    push_pstr(&mut ins, "Tag");
    ins.push(0x03);
    ins.extend_from_slice(&MANAGE_FILES_TAG.to_le_bytes());
    ins.push(0x00);
    ins.push(0x00);

    let mut out = Vec::with_capacity(src.len() + ins.len());
    out.extend_from_slice(&src[..at]);
    out.extend_from_slice(&ins);
    out.extend_from_slice(&src[at..]);
    Ok(out)
}

/// Decoded cursor metadata from a 1/4/8/24/32-bpp `RT_CURSOR` DIB resource.
#[derive(Debug, PartialEq, Eq)]
pub struct DecodedCursorStats {
    pub width: u32,
    pub height: u32,
    pub hot_x: u32,
    pub hot_y: u32,
    pub invert: u32,
    pub alpha: u32,
    pub transparent: u32,
    pub opaque: u32,
}

/// Pure-Rust bounds-checked `RT_CURSOR` DIB decoder (1, 4, 8, 24, 32 bpp) writing RGBA pixels
/// top-row-first into `rgba_out`. Checks total size BEFORE reading palette or pixel masks.
pub fn decode_cursor_dib(cdata: &[u8], rgba_out: &mut [u8]) -> Result<DecodedCursorStats, &'static core::ffi::CStr> {
    if cdata.len() < 4 + 40 {
        return Err(c"the RT_CURSOR is shorter than its hot spot and BITMAPINFOHEADER");
    }
    let r16 = |o: usize| u16::from_le_bytes([cdata[o], cdata[o + 1]]) as u32;
    let r32 = |o: usize| u32::from_le_bytes([cdata[o], cdata[o + 1], cdata[o + 2], cdata[o + 3]]);

    let hx = r16(0);
    let hy = r16(2);
    let p = 4usize;
    if r32(p) != 40 {
        return Err(c"the RT_CURSOR's DIB header is not a BITMAPINFOHEADER (size 40)");
    }
    let w = r32(p + 4);
    let h2 = r32(p + 8);
    let planes = r16(p + 12);
    let bpp = r16(p + 14);
    let comp = r32(p + 16);
    let clr = r32(p + 32);

    if planes != 1 || comp != 0 {
        return Err(c"the RT_CURSOR's DIB is compressed or has more than one plane");
    }
    if w == 0 || w as usize > SS_CURSOR_PIC_MAX || h2 == 0 || (h2 & 1) != 0 || (h2 / 2) as usize > SS_CURSOR_PIC_MAX {
        return Err(c"the RT_CURSOR's size is not read (above 256, or biHeight is not twice the height)");
    }
    let hh = h2 / 2;
    if !matches!(bpp, 1 | 4 | 8 | 24 | 32) {
        return Err(c"the RT_CURSOR's bit count is not 1, 4, 8, 24 or 32");
    }
    let pal_n = if bpp <= 8 {
        if clr != 0 {
            clr
        } else {
            1u32 << bpp
        }
    } else {
        0u32
    };
    if bpp <= 8 && pal_n > (1u32 << bpp) {
        return Err(c"the RT_CURSOR's palette has more entries than its bit count");
    }

    let xstride = (w * bpp).div_ceil(32) * 4;
    let astride = w.div_ceil(32) * 4;
    let xoff = 44usize.saturating_add((pal_n as usize).saturating_mul(4));
    let aoff = xoff.saturating_add((xstride as usize).saturating_mul(hh as usize));
    let total_need = aoff.saturating_add((astride as usize).saturating_mul(hh as usize));
    if total_need > cdata.len() {
        return Err(c"the RT_CURSOR is shorter than its XOR and AND masks");
    }

    let need_out = (w as usize) * (hh as usize) * 4;
    if need_out > rgba_out.len() {
        return Err(c"the RT_CURSOR's size is not read (above 256, or biHeight is not twice the height)");
    }

    let mut pal = [[0u8; 3]; 256];
    for (i, entry) in pal.iter_mut().enumerate().take(pal_n as usize) {
        let po = 44 + 4 * i;
        *entry = [cdata[po + 2], cdata[po + 1], cdata[po]];
    }

    let mut alpha = 0u32;
    if bpp == 32 {
        'scan: for y in 0..hh as usize {
            let row = xoff + (xstride as usize) * (hh as usize - 1 - y);
            for x in 0..w as usize {
                if cdata[row + 4 * x + 3] != 0 {
                    alpha = 1;
                    break 'scan;
                }
            }
        }
    }

    let mut invert = 0u32;
    let mut transparent = 0u32;
    let mut opaque = 0u32;

    for y in 0..hh as usize {
        let src = hh as usize - 1 - y;
        let xrow = xoff + (xstride as usize) * src;
        let arow = aoff + (astride as usize) * src;
        for x in 0..w as usize {
            let dst = 4 * (y * (w as usize) + x);
            if bpp == 32 && alpha != 0 {
                let px = xrow + 4 * x;
                let a = cdata[px + 3];
                rgba_out[dst] = cdata[px + 2];
                rgba_out[dst + 1] = cdata[px + 1];
                rgba_out[dst + 2] = cdata[px];
                rgba_out[dst + 3] = a;
                if a == 0 {
                    transparent += 1;
                } else if a == 255 {
                    opaque += 1;
                }
                continue;
            }
            let bit = ((cdata[arow + (x >> 3)] >> (7 - (x & 7))) & 1) as u32;
            let (rawv, mut r, mut g, mut b) = match bpp {
                1 => (((cdata[xrow + (x >> 3)] >> (7 - (x & 7))) & 1) as u32, 0, 0, 0),
                4 => {
                    let byte = cdata[xrow + (x >> 1)] as u32;
                    let v = if (x & 1) != 0 { byte & 15 } else { byte >> 4 };
                    (v, 0, 0, 0)
                }
                8 => (cdata[xrow + x] as u32, 0, 0, 0),
                _ => {
                    let px = xrow + (bpp as usize / 8) * x;
                    let bb = cdata[px];
                    let gg = cdata[px + 1];
                    let rr = cdata[px + 2];
                    let v = (rr as u32) | ((gg as u32) << 8) | ((bb as u32) << 16);
                    (v, rr, gg, bb)
                }
            };
            if bpp <= 8 {
                if rawv >= pal_n {
                    return Err(c"a pixel names a palette entry that the palette does not have");
                }
                let rgb = pal[rawv as usize];
                r = rgb[0];
                g = rgb[1];
                b = rgb[2];
            }
            if bit != 0 {
                if rawv != 0 {
                    rgba_out[dst..dst + 4].copy_from_slice(&[0, 0, 0, 255]);
                    invert += 1;
                } else {
                    rgba_out[dst..dst + 4].copy_from_slice(&[0, 0, 0, 0]);
                    transparent += 1;
                }
            } else {
                rgba_out[dst..dst + 4].copy_from_slice(&[r, g, b, 255]);
                opaque += 1;
            }
        }
    }

    Ok(DecodedCursorStats {
        width: w,
        height: hh,
        hot_x: hx,
        hot_y: hy,
        invert,
        alpha,
        transparent,
        opaque,
    })
}

/// Abstract read-only byte source for PE image resource directory parsing (testable in pure Rust!).
pub trait PeReader {
    fn r8(&self, addr: u64) -> u8;
    fn r16(&self, addr: u64) -> u16;
    fn r32(&self, addr: u64) -> u32;
    fn r64(&self, addr: u64) -> u64;
    fn read_slice(&self, addr: u64, len: usize) -> Vec<u8>;
}

#[derive(Clone, Copy, Debug)]
pub struct ResImg {
    pub base: u64,
    pub dir: u64,
    pub dir_rva: u32,
    pub dir_size: u32,
    pub image_size: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ResStop {
    NoMz(u64),
    Msg(&'static str),
}

impl ResImg {
    pub fn open<R: PeReader>(rd: &R, base: u64) -> Result<Self, ResStop> {
        if rd.r16(base) != 0x5a4d {
            return Err(ResStop::NoMz(base));
        }
        let lfanew = rd.r32(base.wrapping_add(0x3c));
        if !(0x40..=0x1000).contains(&lfanew) {
            return Err(ResStop::Msg("e_lfanew of the mapped image is out of range"));
        }
        let nt = base.wrapping_add(lfanew as u64);
        if rd.r32(nt) != 0x4550 {
            return Err(ResStop::Msg("no PE signature in the mapped image"));
        }
        if rd.r16(nt + 24) != 0x20b {
            return Err(ResStop::Msg("the mapped image is not PE32+"));
        }
        if rd.r64(nt + 24 + 24) != base {
            return Err(ResStop::Msg(
                "ImageBase of the mapped image is not the address it is mapped at",
            ));
        }
        let image_size = rd.r32(nt + 24 + 56);
        let nrva = rd.r32(nt + 24 + 108);
        let (dir_rva, dir_size) = if nrva > 2 {
            (rd.r32(nt + 24 + 112 + 16), rd.r32(nt + 24 + 112 + 20))
        } else {
            (0, 0)
        };
        if dir_rva == 0 {
            return Ok(Self {
                base,
                dir: 0,
                dir_rva: 0,
                dir_size: 0,
                image_size,
            });
        }
        if (dir_rva as u64)
            .checked_add(dir_size as u64)
            .is_none_or(|e| e > image_size as u64)
        {
            return Err(ResStop::Msg("resource directory lies outside the image"));
        }
        Ok(Self {
            base,
            dir: base.wrapping_add(dir_rva as u64),
            dir_rva,
            dir_size,
            image_size,
        })
    }

    #[inline]
    pub fn d16<R: PeReader>(&self, rd: &R, off: u64) -> Result<u16, ResStop> {
        if off.checked_add(2).is_none_or(|e| e > self.dir_size as u64) {
            return Err(ResStop::Msg(
                "malformed resource directory (offset outside the directory)",
            ));
        }
        Ok(rd.r16(self.dir.wrapping_add(off)))
    }

    #[inline]
    pub fn d32<R: PeReader>(&self, rd: &R, off: u64) -> Result<u32, ResStop> {
        if off.checked_add(4).is_none_or(|e| e > self.dir_size as u64) {
            return Err(ResStop::Msg(
                "malformed resource directory (offset outside the directory)",
            ));
        }
        Ok(rd.r32(self.dir.wrapping_add(off)))
    }

    pub fn name_equal<R: PeReader>(&self, rd: &R, field: u32, want: &[u16]) -> Result<bool, ResStop> {
        let o = (field & 0x7fff_ffff) as u64;
        let n = self.d16(rd, o)? as usize;
        if n != want.len() {
            return Ok(false);
        }
        for (j, &wc) in want.iter().enumerate() {
            let uoff = o
                .checked_add(2)
                .and_then(|v| v.checked_add((j as u64) * 2))
                .ok_or(ResStop::Msg(
                    "malformed resource directory (offset outside the directory)",
                ))?;
            if w_fold(self.d16(rd, uoff)?) != w_fold(wc) {
                return Ok(false);
            }
        }
        Ok(true)
    }

    pub fn table_find<R: PeReader>(&self, rd: &R, off: u32, key: &ResKey) -> Result<Option<u32>, ResStop> {
        let base_off = off as u64;
        let nn = self.d16(rd, base_off + 12)? as u64;
        let ni = self.d16(rd, base_off + 14)? as u64;
        match key {
            ResKey::Id(id) => {
                for i in nn..(nn + ni) {
                    let eoff = base_off
                        .checked_add(16)
                        .and_then(|v| v.checked_add(i.checked_mul(8)?))
                        .ok_or(ResStop::Msg(
                            "malformed resource directory (offset outside the directory)",
                        ))?;
                    let a = self.d32(rd, eoff)?;
                    if (a >> 31) != 0 {
                        return Err(ResStop::Msg(
                            "malformed resource directory (ID entry with the string flag)",
                        ));
                    }
                    if a == *id {
                        return Ok(Some(self.d32(rd, eoff + 4)?));
                    }
                }
            }
            ResKey::Name(units) => {
                for i in 0..nn {
                    let eoff = base_off
                        .checked_add(16)
                        .and_then(|v| v.checked_add(i.checked_mul(8)?))
                        .ok_or(ResStop::Msg(
                            "malformed resource directory (offset outside the directory)",
                        ))?;
                    let a = self.d32(rd, eoff)?;
                    if (a >> 31) == 0 {
                        return Err(ResStop::Msg(
                            "malformed resource directory (name entry without the string flag)",
                        ));
                    }
                    if self.name_equal(rd, a, units)? {
                        return Ok(Some(self.d32(rd, eoff + 4)?));
                    }
                }
            }
        }
        Ok(None)
    }

    /// Returns `Ok(Ok(entry_off))` on match, `Ok(Err(win32_err))` when absent, `Err(stop)` when malformed.
    pub fn find_leaf<R: PeReader>(&self, rd: &R, ktype: &ResKey, kname: &ResKey) -> Result<Result<u32, u32>, ResStop> {
        if self.dir_rva == 0 {
            return Ok(Err(SS_ERROR_RESOURCE_DATA_NOT_FOUND));
        }
        let Some(ft) = self.table_find(rd, 0, ktype)? else {
            return Ok(Err(SS_ERROR_RESOURCE_TYPE_NOT_FOUND));
        };
        if (ft >> 31) == 0 {
            return Err(ResStop::Msg(
                "malformed resource directory (data entry at the type level)",
            ));
        }
        let Some(fn_) = self.table_find(rd, ft & 0x7fff_ffff, kname)? else {
            return Ok(Err(SS_ERROR_RESOURCE_NAME_NOT_FOUND));
        };
        if (fn_ >> 31) == 0 {
            return Err(ResStop::Msg(
                "malformed resource directory (data entry at the name level)",
            ));
        }
        let loff = (fn_ & 0x7fff_ffff) as u64;
        let n = self.d16(rd, loff + 12)? as u32 + self.d16(rd, loff + 14)? as u32;
        if n == 0 {
            return Ok(Err(SS_ERROR_RESOURCE_LANG_NOT_FOUND));
        }
        if n > 1 {
            return Err(ResStop::Msg(
                "several language leaves for one (type, name): the language choice is not defined",
            ));
        }
        let f = self.d32(rd, loff + 20)?;
        if (f >> 31) != 0 {
            return Err(ResStop::Msg(
                "malformed resource directory (subdirectory at the language level)",
            ));
        }
        Ok(Ok(f))
    }

    pub fn leaf_data<R: PeReader>(&self, rd: &R, entry: u32) -> Result<(u64, u32), ResStop> {
        let rva = self.d32(rd, entry as u64)?;
        let sz = self.d32(rd, entry as u64 + 4)?;
        if (rva as u64)
            .checked_add(sz as u64)
            .is_none_or(|e| e > self.image_size as u64)
        {
            return Err(ResStop::Msg("resource data lies outside the image"));
        }
        Ok((self.base.wrapping_add(rva as u64), sz))
    }

    pub fn walk<R: PeReader>(&self, rd: &R, match_data: bool, value: u64) -> Result<Option<u32>, ResStop> {
        if self.dir_rva == 0 {
            return Ok(None);
        }
        let nt = self.d16(rd, 12)? as u64 + self.d16(rd, 14)? as u64;
        for i in 0..nt {
            let ti = self.d32(rd, 20 + 8 * i)?;
            if (ti >> 31) == 0 {
                return Err(ResStop::Msg(
                    "malformed resource directory (data entry at the type level)",
                ));
            }
            let ti = (ti & 0x7fff_ffff) as u64;
            let nj = self.d16(rd, ti + 12)? as u64 + self.d16(rd, ti + 14)? as u64;
            for j in 0..nj {
                let nf = self.d32(rd, ti + 20 + 8 * j)?;
                if (nf >> 31) == 0 {
                    return Err(ResStop::Msg(
                        "malformed resource directory (data entry at the name level)",
                    ));
                }
                let nf = (nf & 0x7fff_ffff) as u64;
                let nk = self.d16(rd, nf + 12)? as u64 + self.d16(rd, nf + 14)? as u64;
                for k in 0..nk {
                    let lf = self.d32(rd, nf + 20 + 8 * k)?;
                    if (lf >> 31) != 0 {
                        return Err(ResStop::Msg(
                            "malformed resource directory (subdirectory at the language level)",
                        ));
                    }
                    let matched = if !match_data {
                        self.dir.wrapping_add(lf as u64) == value
                    } else {
                        self.base.wrapping_add(self.d32(rd, lf as u64)? as u64) == value
                    };
                    if matched {
                        return Ok(Some(lf));
                    }
                }
            }
        }
        Ok(None)
    }

    pub fn cursor_group_ok<R: PeReader>(&self, rd: &R, kn: &ResKey) -> Result<bool, ResStop> {
        let entry = match self.find_leaf(rd, &ResKey::Id(RT_GROUP_CURSOR_ID), kn)? {
            Ok(e) => e,
            Err(_) => return Ok(false),
        };
        let (data, size) = self.leaf_data(rd, entry)?;
        if size < 6 {
            return Err(ResStop::Msg("RT_GROUP_CURSOR is shorter than its NEWHEADER"));
        }
        if rd.r16(data) != 0 || rd.r16(data + 2) != 2 {
            return Err(ResStop::Msg(
                "RT_GROUP_CURSOR NEWHEADER is not (Reserved 0, ResType RES_CURSOR)",
            ));
        }
        let count = rd.r16(data + 4) as u64;
        if count == 0 || 6u64.checked_add(14 * count).is_none_or(|e| e > size as u64) {
            return Err(ResStop::Msg("RT_GROUP_CURSOR ResCount does not fit the resource"));
        }
        for i in 0..count {
            let cid = rd.r16(data + 6 + 14 * i + 12) as u32;
            if self
                .find_leaf(rd, &ResKey::Id(RT_CURSOR_ID), &ResKey::Id(cid))?
                .is_err()
            {
                return Ok(false);
            }
        }
        Ok(true)
    }

    pub fn version_block<R: PeReader>(&self, rd: &R) -> Result<Option<(u64, u32)>, ResStop> {
        if self.dir_rva == 0 {
            return Ok(None);
        }
        let Some(f) = self.table_find(rd, 0, &ResKey::Id(RT_VERSION_ID))? else {
            return Ok(None);
        };
        if (f >> 31) == 0 {
            return Err(ResStop::Msg(
                "malformed resource directory (data entry at the type level)",
            ));
        }
        let off = (f & 0x7fff_ffff) as u64;
        let n = self.d16(rd, off + 12)? as u32 + self.d16(rd, off + 14)? as u32;
        if n == 0 {
            return Ok(None);
        }
        if n > 1 {
            return Err(ResStop::Msg("several RT_VERSION names: the choice is not defined"));
        }
        let f2 = self.d32(rd, off + 20)?;
        if (f2 >> 31) == 0 {
            return Err(ResStop::Msg(
                "malformed resource directory (data entry at the name level)",
            ));
        }
        let off2 = (f2 & 0x7fff_ffff) as u64;
        let n2 = self.d16(rd, off2 + 12)? as u32 + self.d16(rd, off2 + 14)? as u32;
        if n2 == 0 {
            return Ok(None);
        }
        if n2 > 1 {
            return Err(ResStop::Msg(
                "several language leaves for the RT_VERSION: the language choice is not defined",
            ));
        }
        let e = self.d32(rd, off2 + 20)?;
        if (e >> 31) != 0 {
            return Err(ResStop::Msg(
                "malformed resource directory (subdirectory at the language level)",
            ));
        }
        Ok(Some(self.leaf_data(rd, e)?))
    }

    pub fn icon_group_pick<R: PeReader>(
        &self,
        rd: &R,
        kn: &ResKey,
        cx: u32,
        cy: u32,
        depth: u32,
    ) -> Result<Option<[u64; 5]>, ResStop> {
        let entry = match self.find_leaf(rd, &ResKey::Id(RT_GROUP_ICON_ID), kn)? {
            Ok(e) => e,
            Err(_) => return Ok(None),
        };
        let (data, size) = self.leaf_data(rd, entry)?;
        if size < 6 {
            return Err(ResStop::Msg("RT_GROUP_ICON is shorter than its NEWHEADER"));
        }
        if rd.r16(data) != 0 || rd.r16(data + 2) != 1 {
            return Err(ResStop::Msg(
                "RT_GROUP_ICON NEWHEADER is not (Reserved 0, ResType RES_ICON)",
            ));
        }
        let count = rd.r16(data + 4) as u64;
        if count == 0 || 6u64.checked_add(14 * count).is_none_or(|e| e > size as u64) {
            return Err(ResStop::Msg("RT_GROUP_ICON ResCount does not fit the resource"));
        }

        let mut best_area = 0u32;
        let mut bw = 0u32;
        let mut bh = 0u32;
        for i in 0..count {
            let e = data + 6 + 14 * i;
            let w = match rd.r8(e) as u32 {
                0 => 256,
                v => v,
            };
            let h = match rd.r8(e + 1) as u32 {
                0 => 256,
                v => v,
            };
            if rd.r16(e + 4) != 1 {
                return Err(ResStop::Msg(
                    "an RT_GROUP_ICON entry has Planes other than 1: the pages do not say how a depth is made of it",
                ));
            }
            if w > cx || h > cy {
                continue;
            }
            let area = w * h;
            if area > best_area {
                best_area = area;
                bw = w;
                bh = h;
            }
        }
        if best_area == 0 {
            return Err(ResStop::Msg(
                "every entry of the RT_GROUP_ICON exceeds the requested size: the page gives no rule for it",
            ));
        }

        let mut have = false;
        let mut bd = 0u32;
        let mut bid = 0u16;
        let mut tie = 0u32;
        for i in 0..count {
            let e = data + 6 + 14 * i;
            let w = match rd.r8(e) as u32 {
                0 => 256,
                v => v,
            };
            let h = match rd.r8(e + 1) as u32 {
                0 => 256,
                v => v,
            };
            if w != bw || h != bh {
                continue;
            }
            let d = rd.r16(e + 6) as u32;
            let better = if !have {
                true
            } else if bd == depth {
                false
            } else if d == depth {
                true
            } else if bd < depth {
                d < depth && d > bd
            } else {
                d < bd
            };
            if have && d == bd {
                tie += 1;
            }
            if better {
                bd = d;
                bid = rd.r16(e + 12);
                tie = 0;
                have = true;
            }
        }
        if tie != 0 {
            return Err(ResStop::Msg(
                "two entries of the RT_GROUP_ICON have the same size and the same depth: the page does not say which one is chosen",
            ));
        }
        let icon_entry = match self.find_leaf(rd, &ResKey::Id(RT_ICON_ID), &ResKey::Id(bid as u32))? {
            Ok(e) => e,
            Err(_) => {
                return Err(ResStop::Msg(
                    "the RT_ICON that the chosen RT_GROUP_ICON entry names does not exist",
                ));
            }
        };
        let (cdata, csize) = self.leaf_data(rd, icon_entry)?;
        if csize >= 4 && rd.r32(cdata) == 0x474e_5089 {
            return Err(ResStop::Msg("the chosen RT_ICON is PNG-compressed: not read"));
        }
        if csize < 40
            || rd.r32(cdata) != 40
            || rd.r32(cdata + 4) != bw
            || rd.r32(cdata + 8) != 2 * bh
            || rd.r16(cdata + 14) as u32 != bd
        {
            return Err(ResStop::Msg(
                "the BITMAPINFOHEADER of the chosen RT_ICON does not agree with the RT_GROUP_ICON entry",
            ));
        }
        Ok(Some([data, bw as u64, bh as u64, bd as u64, bid as u64]))
    }
}

// ============================================================================================
// C ABI Exports (linked into engine.wasm & native runtime tests)
// ============================================================================================

#[cfg(not(test))]
mod ffi {
    use super::*;
    use crate::abi::*;

    struct GuestReader;

    impl PeReader for GuestReader {
        #[inline]
        fn r8(&self, addr: u64) -> u8 {
            ld_u8(addr)
        }
        #[inline]
        fn r16(&self, addr: u64) -> u16 {
            ld_u16(addr)
        }
        #[inline]
        fn r32(&self, addr: u64) -> u32 {
            ld_u32(addr)
        }
        #[inline]
        fn r64(&self, addr: u64) -> u64 {
            ld_u64(addr)
        }
        fn read_slice(&self, addr: u64, len: usize) -> Vec<u8> {
            read_guest_bytes(addr, len)
        }
    }

    static mut DFM_COPY_VA: u64 = 0;
    static mut DFM_COPY_SIZE: u32 = 0;
    static mut CURSOR_PIC_RGBA: [u8; SS_CURSOR_PIC_MAX * SS_CURSOR_PIC_MAX * 4] =
        [0u8; SS_CURSOR_PIC_MAX * SS_CURSOR_PIC_MAX * 4];

    fn cstr_to_str<'a>(p: *const u8) -> &'a str {
        if p.is_null() {
            return "(null)";
        }
        unsafe {
            let mut n = 0usize;
            while *p.add(n) != 0 {
                n += 1;
            }
            core::str::from_utf8_unchecked(core::slice::from_raw_parts(p, n))
        }
    }

    fn unwrap_res<T>(api: &str, r: Result<T, ResStop>) -> T {
        match r {
            Ok(v) => v,
            Err(ResStop::Msg(m)) => stop_str(api, m),
            Err(ResStop::NoMz(b)) => {
                let mut f = ByteFmt::with_capacity(96);
                let _ = write!(f, "no PE image is mapped at {:#x} (no MZ signature)", b);
                f.push_byte(0);
                let mut a = Vec::with_capacity(api.len() + 1);
                a.extend_from_slice(api.as_bytes());
                a.push(0);
                unsafe { ss_stop(a.as_ptr(), f.0.as_ptr()) }
            }
        }
    }

    fn check_module(api: &str, h: u64, null_ok: bool) -> u64 {
        if h == SS_EXE_HANDLE {
            return h;
        }
        if h == 0 {
            if null_ok {
                return SS_EXE_HANDLE;
            }
            stop_str(api, "hInstance is NULL (the page does not define it)");
        }
        unsafe {
            if ss_rt_realmod_present() != 0 && ss_rt_realmod_find_handle(h) >= 0 {
                return h;
            }
            let cnt = ss_rt_module_count();
            for i in 0..cnt {
                if ss_rt_module_handle(i) == h {
                    let mname = cstr_to_str(ss_rt_module_name(i));
                    stderr_fmt(format_args!(
                        "fle: {}: module {} has no resources in this runtime (only the lifted DLL does)\n",
                        api, mname
                    ));
                    ss_rt_abort();
                }
            }
            stderr_fmt(format_args!(
                "fle: {}: hModule {:#x} is not a module handle of this runtime\n",
                api, h
            ));
            ss_rt_abort();
        }
    }

    fn key_from_guest(api: &str, v: u64) -> ResKey {
        let units = if (v >> 16) == 0 {
            None
        } else {
            Some(read_guest_wstr(api, v, RES_NAME_MAX))
        };
        match parse_res_key(v, units) {
            Ok(k) => k,
            Err(why) => stop_str(api, why),
        }
    }

    fn key_from_guest_a(api: &str, v: u64) -> ResKey {
        match ansi_res_key(v, ld_u8) {
            Ok(k) => k,
            Err(why) => stop_str(api, why),
        }
    }

    /// kernel32!FindResourceW and FindResourceA: the leaf of (type, name) in the module `h`, with the names read by `key`.
    fn find_resource(api: &str, h: u64, pname: u64, ptype: u64, key: fn(&str, u64) -> ResKey) -> u64 {
        let base = check_module(api, h, true);
        let im = unwrap_res(api, ResImg::open(&GuestReader, base));
        let kt = key(api, ptype);
        let kn = key(api, pname);
        match unwrap_res(api, im.find_leaf(&GuestReader, &kt, &kn)) {
            Ok(entry) => im.dir.wrapping_add(entry as u64),
            Err(err) => {
                set_last_error(err);
                0
            }
        }
    }

    fn dfm_main_data(api: &str, va: u64, size: &mut u32, base: u64) -> u64 {
        if va != base.wrapping_add(DFM_MAIN_RVA) || *size != DFM_MAIN_SIZE {
            return va;
        }
        let _guard = lock_res();
        unsafe {
            if DFM_COPY_VA == 0 {
                let src = read_guest_bytes(va, *size as usize);
                let patched = match patch_main_dfm(&src) {
                    Ok(v) => v,
                    Err(why) => stop_str(api, why),
                };
                let ptr = malloc_copy(&patched);
                DFM_COPY_VA = ptr as usize as u64;
                DFM_COPY_SIZE = patched.len() as u32;
            }
            *size = DFM_COPY_SIZE;
            DFM_COPY_VA
        }
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_FindResourceW() {
        let r = find_resource("FindResourceW", reg_get(1), reg_get(2), reg_get(8), key_from_guest);
        reg_set(0, r);
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_FindResourceA() {
        let r = find_resource("FindResourceA", reg_get(1), reg_get(2), reg_get(8), key_from_guest_a);
        reg_set(0, r);
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_LoadResource() {
        let api = "LoadResource";
        let h = reg_get(1);
        let hres = reg_get(2);
        let base = check_module(api, h, true);
        let im = unwrap_res(api, ResImg::open(&GuestReader, base));
        if hres == 0 {
            stop_str(
                api,
                "hResInfo is NULL (the page defines only a handle returned by FindResource)",
            );
        }
        let Some(entry) = unwrap_res(api, im.walk(&GuestReader, false, hres)) else {
            stop_str(
                api,
                "hResInfo is not a resource handle returned by FindResourceW for this module",
            );
        };
        let (va, mut size) = unwrap_res(api, im.leaf_data(&GuestReader, entry));
        let out_va = dfm_main_data(api, va, &mut size, im.base);
        reg_set(0, out_va);
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_LockResource() {
        let api = "LockResource";
        let hres = reg_get(1);
        let im = unwrap_res(api, ResImg::open(&GuestReader, SS_EXE_HANDLE));
        if hres == 0 {
            stop_str(
                api,
                "hResData is NULL (the page allows only a successful LoadResource result)",
            );
        }
        {
            let _guard = lock_res();
            let copy_va = unsafe { DFM_COPY_VA };
            if copy_va != 0 && hres == copy_va {
                reg_set(0, hres);
                return;
            }
        }
        let mut found = unwrap_res(api, im.walk(&GuestReader, true, hres)).is_some();
        if !found && unsafe { ss_rt_realmod_present() != 0 } {
            let mut k = 0i32;
            loop {
                let b = unsafe { ss_rt_realmod_base_of(k) };
                if b == 0 {
                    break;
                }
                if unsafe { ss_rt_realmod_image_mapped(k) != 0 } {
                    let rim = unwrap_res(api, ResImg::open(&GuestReader, b));
                    if unwrap_res(api, rim.walk(&GuestReader, true, hres)).is_some() {
                        found = true;
                        break;
                    }
                }
                k += 1;
            }
        }
        if !found {
            stop_str(api, "hResData is not a LoadResource result for the lifted DLL");
        }
        reg_set(0, hres);
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_SizeofResource() {
        let api = "SizeofResource";
        let h = reg_get(1);
        let hres = reg_get(2);
        let base = check_module(api, h, true);
        let im = unwrap_res(api, ResImg::open(&GuestReader, base));
        if hres == 0 {
            stop_str(
                api,
                "hResInfo is NULL (the page defines only a handle returned by FindResource)",
            );
        }
        let Some(entry) = unwrap_res(api, im.walk(&GuestReader, false, hres)) else {
            stop_str(
                api,
                "hResInfo is not a resource handle returned by FindResourceW for this module",
            );
        };
        let (va, mut size) = unwrap_res(api, im.leaf_data(&GuestReader, entry));
        let _ = dfm_main_data(api, va, &mut size, im.base);
        reg_set(0, size as u64);
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_FreeResource() {
        reg_set(0, 0);
    }

    #[no_mangle]
    pub extern "C" fn ss_imp_LoadStringW() {
        let api = "LoadStringW";
        let h = reg_get(1);
        let uid = reg_get(2) as u32;
        let buf = reg_get(8);
        let cch = (reg_get(9) as u32) as i32;

        let base = check_module(api, h, false);
        if cch < 0 {
            stop_str(api, "cchBufferMax is negative (not defined)");
        }
        if uid > LOADSTR_ID_MAX {
            stop_str(api, "uID above 0xFFFF (STRINGTABLE IDs are 16-bit; not defined)");
        }
        if buf == 0 {
            stop_str(
                api,
                "lpBuffer is NULL (it receives the string or a pointer, not defined as optional)",
            );
        }
        let im = unwrap_res(api, ResImg::open(&GuestReader, base));
        let entry = match unwrap_res(
            api,
            im.find_leaf(&GuestReader, &ResKey::Id(RT_STRING_ID), &ResKey::Id((uid >> 4) + 1)),
        ) {
            Ok(e) => e,
            Err(err) => {
                set_last_error(err);
                reg_set(0, 0);
                return;
            }
        };
        let (data, size) = unwrap_res(api, im.leaf_data(&GuestReader, entry));
        let idx = uid & 15;
        let mut p = 0u64;
        let len: u32;
        let mut i = 0u32;
        loop {
            if p + 2 > size as u64 {
                stop_str(api, "malformed string block (shorter than its 16 strings)");
            }
            let l = ld_u16(data.wrapping_add(p)) as u32;
            if p + 2 + 2 * (l as u64) > size as u64 {
                stop_str(api, "malformed string block (a length runs past the block)");
            }
            if i == idx {
                len = l;
                break;
            }
            p += 2 + 2 * (l as u64);
            i += 1;
        }
        if len == 0 {
            set_last_error(SS_ERROR_RESOURCE_NAME_NOT_FOUND);
            reg_set(0, 0);
            return;
        }
        if cch == 0 {
            st_u64(buf, data.wrapping_add(p + 2));
            reg_set(0, len as u64);
            return;
        }
        let n = len.min((cch - 1) as u32);
        if n > 0 {
            let bytes = read_guest_bytes(data.wrapping_add(p + 2), (n as usize) * 2);
            write_guest_bytes(buf, &bytes);
        }
        st_u16(buf.wrapping_add((n as u64) * 2), 0);
        reg_set(0, n as u64);
    }

    #[no_mangle]
    pub extern "C" fn ss_res_cursor_group_ok_at(api: *const u8, base: u64, id: u32) -> i32 {
        let api_s = cstr_to_str(api);
        let im = unwrap_res(api_s, ResImg::open(&GuestReader, base));
        if unwrap_res(api_s, im.cursor_group_ok(&GuestReader, &ResKey::Id(id))) {
            1
        } else {
            0
        }
    }

    #[no_mangle]
    pub extern "C" fn ss_res_cursor_group_ok(api: *const u8, id: u32) -> i32 {
        ss_res_cursor_group_ok_at(api, SS_EXE_HANDLE, id)
    }

    #[no_mangle]
    pub extern "C" fn ss_icon_group_pick(
        api: *const u8,
        base: u64,
        name: u64,
        cx: u32,
        cy: u32,
        depth: u32,
        out: *mut u64,
    ) -> i32 {
        let api_s = cstr_to_str(api);
        let base = check_module(api_s, base, false);
        let im = unwrap_res(api_s, ResImg::open(&GuestReader, base));
        let kn = key_from_guest(api_s, name);
        match unwrap_res(api_s, im.icon_group_pick(&GuestReader, &kn, cx, cy, depth)) {
            Some(vals) => {
                unsafe {
                    for (i, v) in vals.into_iter().enumerate() {
                        *out.add(i) = v;
                    }
                }
                1
            }
            None => 0,
        }
    }

    #[no_mangle]
    pub extern "C" fn ss_cursor_load_named(api: *const u8, inst: u64, name: u64, handle: *mut u64) -> i32 {
        let api_s = cstr_to_str(api);
        let base = check_module(api_s, inst, false);
        let mut h = SS_LI_MODULE_HANDLE_BASE;
        if base != SS_EXE_HANDLE {
            let rm = unsafe {
                if ss_rt_realmod_present() != 0 {
                    ss_rt_realmod_find_handle(base)
                } else {
                    -1
                }
            };
            if rm < 0 {
                stop_str(
                    api_s,
                    "hInstance is neither the lifted DLL nor a real module: not answered (decision 0125)",
                );
            }
            h = h.wrapping_add(SS_LI_REALMOD_STRIDE * (rm as u64 + 1));
        }
        let im = unwrap_res(api_s, ResImg::open(&GuestReader, base));
        let kn = key_from_guest(api_s, name);
        if let ResKey::Id(id) = kn {
            if !(SS_LI_MODULE_FIRST..=SS_LI_MODULE_LAST).contains(&id) {
                stop_str(
                    api_s,
                    "lpCursorName is an ordinal other than 32762..32767: not answered (decision 0125; the guest loads no other ordinal)",
                );
            }
            if !unwrap_res(api_s, im.cursor_group_ok(&GuestReader, &ResKey::Id(id))) {
                set_last_error(SS_ERROR_RESOURCE_NAME_NOT_FOUND);
                unsafe { *handle = 0 };
                return 0;
            }
            unsafe { *handle = h + 4 * (id as u64 - SS_LI_MODULE_FIRST as u64 + 1) };
            return 1;
        }
        let f = if im.dir_rva == 0 {
            None
        } else {
            unwrap_res(api_s, im.table_find(&GuestReader, 0, &ResKey::Id(RT_GROUP_CURSOR_ID)))
        };
        let Some(f) = f else {
            set_last_error(if im.dir_rva == 0 {
                SS_ERROR_RESOURCE_DATA_NOT_FOUND
            } else {
                SS_ERROR_RESOURCE_TYPE_NOT_FOUND
            });
            unsafe { *handle = 0 };
            return 0;
        };
        if (f >> 31) == 0 {
            stop_str(api_s, "malformed resource directory (data entry at the type level)");
        }
        let off = (f & 0x7fff_ffff) as u64;
        let nn = unwrap_res(api_s, im.d16(&GuestReader, off + 12)) as u32;
        let ResKey::Name(ref want) = kn else { unreachable!() };
        let mut found_i = None;
        for i in 0..nn {
            let a = unwrap_res(api_s, im.d32(&GuestReader, off + 16 + 8 * (i as u64)));
            if (a >> 31) == 0 {
                stop_str(
                    api_s,
                    "malformed resource directory (name entry without the string flag)",
                );
            }
            if unwrap_res(api_s, im.name_equal(&GuestReader, a, want)) {
                found_i = Some(i);
                break;
            }
        }
        let Some(pos) = found_i else {
            set_last_error(SS_ERROR_RESOURCE_NAME_NOT_FOUND);
            unsafe { *handle = 0 };
            return 0;
        };
        if !unwrap_res(api_s, im.cursor_group_ok(&GuestReader, &kn)) {
            set_last_error(SS_ERROR_RESOURCE_NAME_NOT_FOUND);
            unsafe { *handle = 0 };
            return 0;
        }
        if pos >= SS_LI_NAMED_MAX {
            stop_str(
                api_s,
                "more than 256 named RT_GROUP_CURSOR entries: the handle form has room for 256 (decision 0125)",
            );
        }
        unsafe { *handle = h + 4 * (SS_LI_NAMED_FIRST as u64 + pos as u64) };
        1
    }

    fn pic_fail(why: *mut *const u8, msg: &'static core::ffi::CStr) -> i32 {
        if !why.is_null() {
            unsafe { *why = msg.as_ptr() as *const u8 };
        }
        0
    }

    #[no_mangle]
    pub extern "C" fn ss_cursor_picture(hnd: u64, out: *mut FleCursorPic, why: *mut *const u8) -> i32 {
        let _guard = lock_res();
        let api = "ss_cursor_picture";
        if hnd < SS_LI_MODULE_HANDLE_BASE {
            return pic_fail(why, c"the handle is below the handles of the cursors of modules");
        }
        let off = hnd - SS_LI_MODULE_HANDLE_BASE;
        if !off.is_multiple_of(4) {
            return pic_fail(why, c"the handle is not in the slot of a module cursor");
        }
        let k = (off / SS_LI_REALMOD_STRIDE) as u32;
        let q = ((off % SS_LI_REALMOD_STRIDE) / 4) as u32;
        let base = if k == 0 {
            SS_EXE_HANDLE
        } else {
            unsafe {
                if ss_rt_realmod_present() == 0
                    || k > ss_rt_realmod_total()
                    || ss_rt_realmod_image_mapped((k - 1) as i32) == 0
                {
                    return pic_fail(why, c"the cursor is of a real module whose image is not mapped");
                }
                ss_rt_realmod_base((k - 1) as i32)
            }
        };
        let (named, pos, ordinal) = if (SS_LI_NAMED_FIRST..SS_LI_NAMED_FIRST + SS_LI_NAMED_MAX).contains(&q) {
            (1u32, q - SS_LI_NAMED_FIRST, 0u32)
        } else if (1..=(SS_LI_MODULE_LAST - SS_LI_MODULE_FIRST + 1)).contains(&q) {
            (0u32, 0u32, SS_LI_MODULE_FIRST + q - 1)
        } else {
            return pic_fail(why, c"the handle is not a cursor that LoadCursorW loaded from a module");
        };

        let im = unwrap_res(api, ResImg::open(&GuestReader, base));
        let f = if im.dir_rva == 0 {
            None
        } else {
            unwrap_res(api, im.table_find(&GuestReader, 0, &ResKey::Id(RT_GROUP_CURSOR_ID)))
        };
        let Some(f) = f else {
            return pic_fail(why, c"the image has no RT_GROUP_CURSOR");
        };
        if (f >> 31) == 0 {
            stop_str(api, "malformed resource directory (data entry at the type level)");
        }

        let out_ref = unsafe { &mut *out };
        let kn = if named != 0 {
            let off2 = (f & 0x7fff_ffff) as u64;
            let nn = unwrap_res(api, im.d16(&GuestReader, off2 + 12)) as u32;
            if pos >= nn {
                return pic_fail(
                    why,
                    c"the name's position is not one of the named RT_GROUP_CURSOR entries",
                );
            }
            let a = unwrap_res(api, im.d32(&GuestReader, off2 + 16 + 8 * (pos as u64)));
            if (a >> 31) == 0 {
                stop_str(api, "malformed resource directory (name entry without the string flag)");
            }
            let str_off = (a & 0x7fff_ffff) as u64;
            let n = unwrap_res(api, im.d16(&GuestReader, str_off)) as usize;
            if n > RES_NAME_MAX {
                return pic_fail(why, c"the group's name is longer than the page's limit");
            }
            let mut units = Vec::with_capacity(n);
            for i in 0..n {
                units.push(unwrap_res(api, im.d16(&GuestReader, str_off + 2 + 2 * (i as u64))));
            }
            let mut j = 0usize;
            while j < n && j < 63 {
                let u = units[j];
                out_ref.name[j] = if (0x20..0x7f).contains(&u) { u as u8 } else { b'?' };
                j += 1;
            }
            out_ref.name[j] = 0;
            ResKey::Name(units)
        } else {
            out_ref.name[0] = 0;
            ResKey::Id(ordinal)
        };

        let Ok(entry) = unwrap_res(api, im.find_leaf(&GuestReader, &ResKey::Id(RT_GROUP_CURSOR_ID), &kn)) else {
            return pic_fail(why, c"the RT_GROUP_CURSOR of the handle is not in the image");
        };
        let (data, size) = unwrap_res(api, im.leaf_data(&GuestReader, entry));
        if size < 6 + 14 {
            return pic_fail(why, c"the RT_GROUP_CURSOR is shorter than its NEWHEADER and one entry");
        }
        if ld_u16(data) != 0 || ld_u16(data + 2) != 2 {
            return pic_fail(
                why,
                c"the RT_GROUP_CURSOR NEWHEADER is not (Reserved 0, ResType RES_CURSOR)",
            );
        }
        let cnt = ld_u16(data + 4) as u64;
        if cnt != 1 || 6 + 14 * cnt > size as u64 {
            return pic_fail(
                why,
                c"the RT_GROUP_CURSOR does not have exactly one entry that fits: the size is not chosen (not read)",
            );
        }
        let cid = ld_u16(data + 6 + 12) as u32;
        let Ok(centry) = unwrap_res(
            api,
            im.find_leaf(&GuestReader, &ResKey::Id(RT_CURSOR_ID), &ResKey::Id(cid)),
        ) else {
            return pic_fail(why, c"the RT_CURSOR that the group names is not in the image");
        };
        let (cdata_va, csize) = unwrap_res(api, im.leaf_data(&GuestReader, centry));
        let cbytes = read_guest_bytes(cdata_va, csize as usize);
        let rgba_buf = unsafe { &mut *core::ptr::addr_of_mut!(CURSOR_PIC_RGBA) };
        let stats = match decode_cursor_dib(&cbytes, rgba_buf) {
            Ok(s) => s,
            Err(msg) => return pic_fail(why, msg),
        };
        out_ref.width = stats.width;
        out_ref.height = stats.height;
        out_ref.hot_x = stats.hot_x;
        out_ref.hot_y = stats.hot_y;
        out_ref.cursor_id = cid;
        out_ref.named = named;
        out_ref.ordinal = if named != 0 { pos } else { ordinal };
        out_ref.invert = stats.invert;
        out_ref.alpha = stats.alpha;
        out_ref.transparent = stats.transparent;
        out_ref.opaque = stats.opaque;
        out_ref.rgba = rgba_buf.as_ptr();
        out_ref.raw = core::ptr::null();
        1
    }

    #[no_mangle]
    pub extern "C" fn ss_res_version_block_of(api: *const u8, base: u64, va: *mut u64, size: *mut u32) -> i32 {
        let api_s = cstr_to_str(api);
        let im = unwrap_res(api_s, ResImg::open(&GuestReader, base));
        match unwrap_res(api_s, im.version_block(&GuestReader)) {
            Some((v, s)) => {
                unsafe {
                    *va = v;
                    *size = s;
                }
                1
            }
            None => 0,
        }
    }

    #[no_mangle]
    pub extern "C" fn ss_res_version_block(api: *const u8, va: *mut u64, size: *mut u32) -> i32 {
        ss_res_version_block_of(api, SS_EXE_HANDLE, va, size)
    }

    /// Extracts the `RT_VERSION` resource bytes from a raw on-disk PE32/PE32+ file buffer.
    /// Returns 1 when an `RT_VERSION` resource exists (setting `*size_out` and copying up to
    /// `buf_cap` bytes into `buf_out` if non-null), or 0 for non-PE files / PE files without
    /// a version resource.
    ///
    /// # Safety
    /// When `data_len > 0`, `data` must be valid for `data_len` bytes. When `buf_out` is
    /// non-null, it must be valid for `buf_cap` writable bytes. When `size_out` is non-null,
    /// it must be valid for writing a `u32`.
    #[no_mangle]
    pub unsafe extern "C" fn ss_res_version_block_from_pe(
        data: *const u8,
        data_len: u64,
        buf_out: *mut u8,
        buf_cap: u32,
        size_out: *mut u32,
    ) -> i32 {
        if data.is_null() || data_len < 0x40 || data_len > usize::MAX as u64 {
            return 0;
        }
        let slice = unsafe { core::slice::from_raw_parts(data, data_len as usize) };
        let Some(block) = extract_version_block_from_pe_bytes(slice) else {
            return 0;
        };
        if !size_out.is_null() {
            unsafe { *size_out = block.len() as u32 };
        }
        if !buf_out.is_null() && buf_cap > 0 {
            let n = block.len().min(buf_cap as usize);
            unsafe { core::ptr::copy_nonoverlapping(block.as_ptr(), buf_out, n) };
        }
        1
    }
}

/// Parses an unmapped (raw file) PE32/PE32+ buffer and returns its first `RT_VERSION` resource slice, if any.
pub fn extract_version_block_from_pe_bytes(data: &[u8]) -> Option<Vec<u8>> {
    let r16 = |o: usize| -> Option<u16> {
        let b = data.get(o..o.checked_add(2)?)?;
        Some(u16::from_le_bytes([b[0], b[1]]))
    };
    let r32 = |o: usize| -> Option<u32> {
        let b = data.get(o..o.checked_add(4)?)?;
        Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    };

    if r16(0)? != 0x5a4d {
        return None;
    }
    let lfanew = r32(0x3c)? as usize;
    if r32(lfanew)? != 0x4550 {
        return None;
    }
    let nsec = r16(lfanew.checked_add(6)?)? as usize;
    let opt_sz = r16(lfanew.checked_add(20)?)? as usize;
    let opt_off = lfanew.checked_add(24)?;
    let magic = r16(opt_off)?;
    let (nrva_rel, dd_rel) = match magic {
        0x10b => (92usize, 96usize),   // PE32
        0x20b => (108usize, 112usize), // PE32+
        _ => return None,
    };
    let nrva = r32(opt_off.checked_add(nrva_rel)?)?;
    if nrva <= 2 {
        return None;
    }
    let rsrc_rva = r32(opt_off.checked_add(dd_rel + 16)?)?;
    let rsrc_size = r32(opt_off.checked_add(dd_rel + 20)?)?;
    if rsrc_rva == 0 || rsrc_size < 16 {
        return None;
    }

    let sec_table = opt_off.checked_add(opt_sz)?;
    let mut secs: Vec<(u32, u32, u32, u32)> = Vec::with_capacity(nsec.min(96));
    for i in 0..nsec.min(96) {
        let so = sec_table.checked_add(i.checked_mul(40)?)?;
        let vsz = r32(so.checked_add(8)?)?;
        let va = r32(so.checked_add(12)?)?;
        let rsz = r32(so.checked_add(16)?)?;
        let raw = r32(so.checked_add(20)?)?;
        secs.push((va, vsz, raw, rsz));
    }
    let rva_to_off = |rva: u32| -> Option<usize> {
        for &(va, vsz, raw, rsz) in &secs {
            let span = vsz.max(rsz);
            if rva >= va && rva < va.saturating_add(span) {
                let delta = rva - va;
                if delta < rsz {
                    return (raw as usize).checked_add(delta as usize);
                }
            }
        }
        None
    };

    let dir_off = rva_to_off(rsrc_rva)?;
    let dir_end = dir_off.checked_add(rsrc_size as usize)?.min(data.len());
    let dir = data.get(dir_off..dir_end)?;
    let d16 = |o: usize| -> Option<u16> {
        let b = dir.get(o..o.checked_add(2)?)?;
        Some(u16::from_le_bytes([b[0], b[1]]))
    };
    let d32 = |o: usize| -> Option<u32> {
        let b = dir.get(o..o.checked_add(4)?)?;
        Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    };

    // Level 1: find RT_VERSION (ID 16)
    let nn = d16(12)? as usize;
    let ni = d16(14)? as usize;
    let mut type_sub = None;
    for i in nn..nn.checked_add(ni)? {
        let eoff = 16usize.checked_add(i.checked_mul(8)?)?;
        if d32(eoff)? == RT_VERSION_ID {
            let val = d32(eoff + 4)?;
            if (val >> 31) != 0 {
                type_sub = Some((val & 0x7fff_ffff) as usize);
            }
            break;
        }
    }
    let l2 = type_sub?;
    let n2 = (d16(l2.checked_add(12)?)? as usize).checked_add(d16(l2.checked_add(14)?)? as usize)?;
    if n2 == 0 {
        return None;
    }
    let v2 = d32(l2.checked_add(20)?)?;
    if (v2 >> 31) == 0 {
        return None;
    }
    let l3 = (v2 & 0x7fff_ffff) as usize;
    let n3 = (d16(l3.checked_add(12)?)? as usize).checked_add(d16(l3.checked_add(14)?)? as usize)?;
    if n3 == 0 {
        return None;
    }
    let v3 = d32(l3.checked_add(20)?)?;
    if (v3 >> 31) != 0 {
        return None;
    }
    let leaf = v3 as usize;
    let data_rva = d32(leaf)?;
    let data_sz = d32(leaf.checked_add(4)?)? as usize;
    if data_sz == 0 || data_sz > 0x10_0000 {
        return None;
    }
    let off = rva_to_off(data_rva)?;
    Some(data.get(off..off.checked_add(data_sz)?)?.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;

    struct SlicePe {
        base: u64,
        mem: Vec<u8>,
    }

    impl PeReader for SlicePe {
        fn r8(&self, addr: u64) -> u8 {
            self.mem[(addr - self.base) as usize]
        }
        fn r16(&self, addr: u64) -> u16 {
            let o = (addr - self.base) as usize;
            u16::from_le_bytes([self.mem[o], self.mem[o + 1]])
        }
        fn r32(&self, addr: u64) -> u32 {
            let o = (addr - self.base) as usize;
            u32::from_le_bytes([self.mem[o], self.mem[o + 1], self.mem[o + 2], self.mem[o + 3]])
        }
        fn r64(&self, addr: u64) -> u64 {
            let o = (addr - self.base) as usize;
            u64::from_le_bytes(self.mem[o..o + 8].try_into().unwrap())
        }
        fn read_slice(&self, addr: u64, len: usize) -> Vec<u8> {
            let o = (addr - self.base) as usize;
            self.mem[o..o + len].to_vec()
        }
    }

    fn make_minimal_pe(dir_rva: u32, dir_size: u32) -> SlicePe {
        let base = 0x40_0000u64;
        let mut mem = vec![0u8; 0x4000];
        mem[0..2].copy_from_slice(&0x5a4du16.to_le_bytes());
        mem[0x3c..0x40].copy_from_slice(&0x80u32.to_le_bytes());
        let nt = 0x80usize;
        mem[nt..nt + 4].copy_from_slice(&0x4550u32.to_le_bytes());
        mem[nt + 24..nt + 26].copy_from_slice(&0x20bu16.to_le_bytes());
        mem[nt + 48..nt + 56].copy_from_slice(&base.to_le_bytes());
        let mem_len = mem.len() as u32;
        mem[nt + 80..nt + 84].copy_from_slice(&mem_len.to_le_bytes());
        mem[nt + 132..nt + 136].copy_from_slice(&16u32.to_le_bytes());
        mem[nt + 136 + 16..nt + 136 + 20].copy_from_slice(&dir_rva.to_le_bytes());
        mem[nt + 136 + 20..nt + 136 + 24].copy_from_slice(&dir_size.to_le_bytes());
        SlicePe { base, mem }
    }

    #[test]
    fn res_key_int_and_hash_decimal_parsing() {
        assert_eq!(parse_res_key(14, None), Ok(ResKey::Id(14)));
        assert_eq!(
            parse_res_key(0x10000, Some("#65535".encode_utf16().collect())),
            Ok(ResKey::Id(65535))
        );
        assert!(parse_res_key(0x10000, Some("#65536".encode_utf16().collect())).is_err());
        assert!(parse_res_key(0x10000, Some("#".encode_utf16().collect())).is_err());
        assert!(parse_res_key(0x10000, Some("#12a".encode_utf16().collect())).is_err());
        assert_eq!(
            parse_res_key(0x10000, Some("TMAIN".encode_utf16().collect())),
            Ok(ResKey::Name("TMAIN".encode_utf16().collect()))
        );
    }

    #[test]
    fn ansi_resource_name_units_are_ascii_and_other_bytes_stop() {
        assert_eq!(ansi_name_units(b"TMAIN"), Ok("TMAIN".encode_utf16().collect()));
        assert_eq!(ansi_name_units(b"#101"), Ok("#101".encode_utf16().collect()));
        assert!(ansi_name_units(&[b'A', 0xE9]).is_err());
        assert_eq!(parse_res_key(0x10000, ansi_name_units(b"#7").ok()), Ok(ResKey::Id(7)));
    }

    #[test]
    fn find_resource_a_name_is_read_from_memory_and_looked_up_in_the_image() {
        let mut pe = make_minimal_pe(0x1000, 0xa0);
        let d = 0x1000usize;
        let put = |mem: &mut Vec<u8>, o: usize, bytes: &[u8]| mem[o..o + bytes.len()].copy_from_slice(bytes);
        // type RT_RCDATA (10) -> name "TMAIN" -> language 1033 -> data entry at 0x90
        put(&mut pe.mem, d + 14, &1u16.to_le_bytes());
        put(&mut pe.mem, d + 16, &10u32.to_le_bytes());
        put(&mut pe.mem, d + 20, &(0x8000_0000u32 | 0x20).to_le_bytes());
        put(&mut pe.mem, d + 0x20 + 12, &1u16.to_le_bytes());
        put(&mut pe.mem, d + 0x30, &(0x8000_0000u32 | 0x40).to_le_bytes());
        put(&mut pe.mem, d + 0x34, &(0x8000_0000u32 | 0x60).to_le_bytes());
        put(&mut pe.mem, d + 0x40, &5u16.to_le_bytes());
        for (i, u) in "TMAIN".encode_utf16().enumerate() {
            put(&mut pe.mem, d + 0x42 + 2 * i, &u.to_le_bytes());
        }
        put(&mut pe.mem, d + 0x60 + 14, &1u16.to_le_bytes());
        put(&mut pe.mem, d + 0x70, &1033u32.to_le_bytes());
        put(&mut pe.mem, d + 0x74, &0x90u32.to_le_bytes());
        put(&mut pe.mem, d + 0x90, &0x2000u32.to_le_bytes());
        put(&mut pe.mem, d + 0x94, &0x20u32.to_le_bytes());
        // ANSI strings in the image: "tmain" (another case), "TMAIX" (absent), and one byte of 0xE9 (stops)
        put(&mut pe.mem, 0x3000, b"tmain\0");
        put(&mut pe.mem, 0x3010, b"TMAIX\0");
        put(&mut pe.mem, 0x3020, &[b'T', 0xe9, 0]);

        let im = ResImg::open(&pe, pe.base).unwrap();
        let key_at = |addr: u64| ansi_res_key(addr, |a| pe.r8(a));
        let ty = ResKey::Id(10);
        assert_eq!(key_at(10), Ok(ResKey::Id(10)));
        assert_eq!(
            im.find_leaf(&pe, &ty, &key_at(pe.base + 0x3000).unwrap()).unwrap(),
            Ok(0x90)
        );
        assert_eq!(
            im.find_leaf(&pe, &ty, &key_at(pe.base + 0x3010).unwrap()).unwrap(),
            Err(SS_ERROR_RESOURCE_NAME_NOT_FOUND)
        );
        assert!(key_at(pe.base + 0x3020).is_err());
    }

    #[test]
    fn pe_rsrc_rejects_malformed_and_overflowing_offsets() {
        let mut pe = make_minimal_pe(0x1000, 0x100);
        // Set type table entry count to 0xFFFF to test u32/u64 overflow resistance
        let d = 0x1000usize;
        pe.mem[d + 14..d + 16].copy_from_slice(&0xFFFFu16.to_le_bytes());
        let im = ResImg::open(&pe, pe.base).unwrap();
        assert!(matches!(
            im.find_leaf(&pe, &ResKey::Id(1), &ResKey::Id(1)),
            Err(ResStop::Msg(_))
        ));

        // Directory extending beyond image_size rejected cleanly
        let pe2 = make_minimal_pe(0x3F00, 0x200);
        assert!(matches!(ResImg::open(&pe2, pe2.base), Err(ResStop::Msg(_))));
    }

    #[test]
    fn dfm_patcher_injects_manage_files_menu_cleanly_and_rejects_bad_dfm() {
        fn pstr(b: &mut Vec<u8>, s: &str) {
            b.push(s.len() as u8);
            b.extend_from_slice(s.as_bytes());
        }
        let mut dfm = b"TPF0".to_vec();
        pstr(&mut dfm, "TQuickMenuItem");
        pstr(&mut dfm, "RevAutoSaveMenu");
        dfm.extend_from_slice(&[0, 0, 0]);
        pstr(&mut dfm, "TQuickMenuItem");
        pstr(&mut dfm, "N91");
        dfm.extend_from_slice(&[0, 0]);

        let patched = patch_main_dfm(&dfm).unwrap();
        assert!(patched.len() > dfm.len());
        assert!(patched
            .windows(b"ManageFilesMenu".len())
            .any(|w| w == b"ManageFilesMenu"));
        assert!(patched.windows(b"Manage files".len()).any(|w| w == b"Manage files"));
        // Verify ManageFilesMenu appears BEFORE N91 and AFTER RevAutoSaveMenu
        let p_rev = patched.windows(15).position(|w| w == b"RevAutoSaveMenu").unwrap();
        let p_mf = patched.windows(15).position(|w| w == b"ManageFilesMenu").unwrap();
        let p_n91 = patched.windows(3).position(|w| w == b"N91").unwrap();
        assert!(p_rev < p_mf && p_mf < p_n91);

        assert!(patch_main_dfm(b"BAD!").is_err());
    }

    #[test]
    fn cursor_dib_decodes_32bpp_alpha_and_1bpp_masks_and_rejects_truncated_palette() {
        // 1. 2x2 32-bpp BGRA cursor with non-zero alpha (ignores AND mask)
        let mut dib = Vec::new();
        dib.extend_from_slice(&1u16.to_le_bytes()); // hot_x = 1
        dib.extend_from_slice(&0u16.to_le_bytes()); // hot_y = 0
        dib.extend_from_slice(&40u32.to_le_bytes()); // biSize
        dib.extend_from_slice(&2u32.to_le_bytes()); // biWidth = 2
        dib.extend_from_slice(&4u32.to_le_bytes()); // biHeight = 2*2
        dib.extend_from_slice(&1u16.to_le_bytes()); // planes = 1
        dib.extend_from_slice(&32u16.to_le_bytes()); // bpp = 32
        dib.extend_from_slice(&[0u8; 24]); // rest of BITMAPINFOHEADER
                                           // Bottom row (y=1): pixel (0,1) transparent, pixel (1,1) opaque red (BGRA: 0,0,255,255)
        dib.extend_from_slice(&[0, 0, 0, 0, 0, 0, 255, 255]);
        // Top row (y=0): pixel (0,0) semi-blue (255,0,0,128), pixel (1,0) opaque green (0,255,0,255)
        dib.extend_from_slice(&[255, 0, 0, 128, 0, 255, 0, 255]);
        // AND mask: 2 rows * 4 bytes stride = 8 bytes
        dib.extend_from_slice(&[0xFF; 8]);

        let mut rgba = vec![0u8; 2 * 2 * 4];
        let st = decode_cursor_dib(&dib, &mut rgba).unwrap();
        assert_eq!(st.width, 2);
        assert_eq!(st.height, 2);
        assert_eq!(st.hot_x, 1);
        assert_eq!(st.alpha, 1);
        assert_eq!(st.transparent, 1);
        assert_eq!(st.opaque, 2);
        // Top-left (0,0) -> RGBA (0,0,255,128)
        assert_eq!(&rgba[0..4], &[0, 0, 255, 128]);
        // Top-right (1,0) -> RGBA (0,255,0,255)
        assert_eq!(&rgba[4..8], &[0, 255, 0, 255]);
        // Bottom-left (0,1) -> RGBA (0,0,0,0)
        assert_eq!(&rgba[8..12], &[0, 0, 0, 0]);
        // Bottom-right (1,1) -> RGBA (255,0,0,255)
        assert_eq!(&rgba[12..16], &[255, 0, 0, 255]);

        // 2. Truncated 8-bpp DIB whose palette claims 256 entries (1024 bytes) in a 60-byte buffer:
        // Old C ss_res.c read pal[i] OOB BEFORE checking total size; Rust cleanly returns Err!
        let mut trunc = vec![0u8; 60];
        trunc[4..8].copy_from_slice(&40u32.to_le_bytes());
        trunc[8..12].copy_from_slice(&1u32.to_le_bytes());
        trunc[12..16].copy_from_slice(&2u32.to_le_bytes());
        trunc[16..18].copy_from_slice(&1u16.to_le_bytes());
        trunc[18..20].copy_from_slice(&8u16.to_le_bytes());
        assert!(decode_cursor_dib(&trunc, &mut rgba).is_err());

        // 3. 1-bpp 2x1 cursor exercising opaque (AND=0), transparent (AND=1,XOR=0), and invert (AND=1,XOR=1)
        let mut d1 = Vec::new();
        d1.extend_from_slice(&0u16.to_le_bytes());
        d1.extend_from_slice(&0u16.to_le_bytes());
        d1.extend_from_slice(&40u32.to_le_bytes());
        d1.extend_from_slice(&3u32.to_le_bytes()); // w=3
        d1.extend_from_slice(&2u32.to_le_bytes()); // h2=2 -> h=1
        d1.extend_from_slice(&1u16.to_le_bytes());
        d1.extend_from_slice(&1u16.to_le_bytes()); // 1bpp
        d1.extend_from_slice(&[0u8; 24]);
        // Palette: 0 = black (0,0,0), 1 = white (255,255,255)
        d1.extend_from_slice(&[0, 0, 0, 0, 255, 255, 255, 0]);
        // XOR row (4B stride): bits 1, 0, 1 => 0b1010_0000 = 0xA0
        d1.extend_from_slice(&[0xA0, 0, 0, 0]);
        // AND row (4B stride): bits 0, 1, 1 => 0b0110_0000 = 0x60
        // px0: AND=0,XOR=1 -> opaque white; px1: AND=1,XOR=0 -> transparent; px2: AND=1,XOR=1 -> invert black
        d1.extend_from_slice(&[0x60, 0, 0, 0]);
        let mut rgba3 = vec![0u8; 3 * 4];
        let st1 = decode_cursor_dib(&d1, &mut rgba3).unwrap();
        assert_eq!((st1.opaque, st1.transparent, st1.invert), (1, 1, 1));
        assert_eq!(&rgba3[0..4], &[255, 255, 255, 255]);
        assert_eq!(&rgba3[4..8], &[0, 0, 0, 0]);
        assert_eq!(&rgba3[8..12], &[0, 0, 0, 255]);
    }

    #[test]
    fn full_three_level_rsrc_lookup_and_error_codes() {
        // Build a synthetic PE32+ image with 1 named RT_RCDATA resource "TEST" -> leaf data "HELLO"
        let mut pe = make_minimal_pe(0x1000, 0x400);
        let d = 0x1000usize;
        // Type directory at 0x00: 0 named, 1 ID (id=10 RT_RCDATA -> subdir 0x20)
        pe.mem[d + 14..d + 16].copy_from_slice(&1u16.to_le_bytes());
        pe.mem[d + 16..d + 20].copy_from_slice(&10u32.to_le_bytes());
        pe.mem[d + 20..d + 24].copy_from_slice(&(0x8000_0020u32).to_le_bytes());
        // Name directory at 0x20: 1 named ("TEST" at 0x80 -> subdir 0x40), 0 ID
        pe.mem[d + 0x20 + 12..d + 0x20 + 14].copy_from_slice(&1u16.to_le_bytes());
        pe.mem[d + 0x20 + 16..d + 0x20 + 20].copy_from_slice(&(0x8000_0080u32).to_le_bytes());
        pe.mem[d + 0x20 + 20..d + 0x20 + 24].copy_from_slice(&(0x8000_0040u32).to_le_bytes());
        // Lang directory at 0x40: 1 ID (1033 -> data entry at 0x60)
        pe.mem[d + 0x40 + 14..d + 0x40 + 16].copy_from_slice(&1u16.to_le_bytes());
        pe.mem[d + 0x40 + 16..d + 0x40 + 20].copy_from_slice(&1033u32.to_le_bytes());
        pe.mem[d + 0x40 + 20..d + 0x40 + 24].copy_from_slice(&0x60u32.to_le_bytes());
        // Data entry at 0x60: RVA=0x2000, size=5
        pe.mem[d + 0x60..d + 0x64].copy_from_slice(&0x2000u32.to_le_bytes());
        pe.mem[d + 0x64..d + 0x68].copy_from_slice(&5u32.to_le_bytes());
        // Name string at 0x80: len=4, "TEST"
        pe.mem[d + 0x80..d + 0x82].copy_from_slice(&4u16.to_le_bytes());
        for (i, ch) in "TEST".encode_utf16().enumerate() {
            pe.mem[d + 0x82 + i * 2..d + 0x84 + i * 2].copy_from_slice(&ch.to_le_bytes());
        }
        pe.mem[0x2000..0x2005].copy_from_slice(b"HELLO");

        let im = ResImg::open(&pe, pe.base).unwrap();
        // Case-insensitive match
        let entry = im
            .find_leaf(&pe, &ResKey::Id(10), &ResKey::Name("test".encode_utf16().collect()))
            .unwrap()
            .unwrap();
        assert_eq!(entry, 0x60);
        let (va, sz) = im.leaf_data(&pe, entry).unwrap();
        assert_eq!((va, sz), (pe.base + 0x2000, 5));
        assert_eq!(pe.read_slice(va, sz as usize), b"HELLO");
        // walk by HRSRC and by data VA
        assert_eq!(im.walk(&pe, false, im.dir + 0x60).unwrap(), Some(0x60));
        assert_eq!(im.walk(&pe, true, va).unwrap(), Some(0x60));
        // Missing type & missing name error codes
        assert_eq!(
            im.find_leaf(&pe, &ResKey::Id(99), &ResKey::Id(1)).unwrap(),
            Err(SS_ERROR_RESOURCE_TYPE_NOT_FOUND)
        );
        assert_eq!(
            im.find_leaf(&pe, &ResKey::Id(10), &ResKey::Name("NOPE".encode_utf16().collect()))
                .unwrap(),
            Err(SS_ERROR_RESOURCE_NAME_NOT_FOUND)
        );
    }

    #[test]
    fn extract_version_block_from_raw_pe_bytes_works_and_rejects_non_pe() {
        assert_eq!(extract_version_block_from_pe_bytes(b"not a pe"), None);
        // Synthetic unmapped PE32+ with 1 section (.rsrc at VA 0x1000, raw 0x200)
        let mut buf = vec![0u8; 0x600];
        buf[0..2].copy_from_slice(&0x5a4du16.to_le_bytes());
        buf[0x3c..0x40].copy_from_slice(&0x80u32.to_le_bytes());
        let nt = 0x80usize;
        buf[nt..nt + 4].copy_from_slice(&0x4550u32.to_le_bytes());
        buf[nt + 6..nt + 8].copy_from_slice(&1u16.to_le_bytes()); // 1 section
        buf[nt + 20..nt + 22].copy_from_slice(&0xf0u16.to_le_bytes()); // SizeOfOptionalHeader
        let opt = nt + 24;
        buf[opt..opt + 2].copy_from_slice(&0x20bu16.to_le_bytes());
        buf[opt + 108..opt + 112].copy_from_slice(&16u32.to_le_bytes()); // NumberOfRvaAndSizes
        buf[opt + 112 + 16..opt + 112 + 20].copy_from_slice(&0x1000u32.to_le_bytes()); // rsrc RVA
        buf[opt + 112 + 20..opt + 112 + 24].copy_from_slice(&0x200u32.to_le_bytes()); // rsrc size
        let sec = opt + 0xf0;
        buf[sec + 8..sec + 12].copy_from_slice(&0x200u32.to_le_bytes()); // VirtualSize
        buf[sec + 12..sec + 16].copy_from_slice(&0x1000u32.to_le_bytes()); // VirtualAddress
        buf[sec + 16..sec + 20].copy_from_slice(&0x200u32.to_le_bytes()); // SizeOfRawData
        buf[sec + 20..sec + 24].copy_from_slice(&0x200u32.to_le_bytes()); // PointerToRawData
        let d = 0x200usize;
        // Level 1: RT_VERSION (16) -> 0x20
        buf[d + 14..d + 16].copy_from_slice(&1u16.to_le_bytes());
        buf[d + 16..d + 20].copy_from_slice(&RT_VERSION_ID.to_le_bytes());
        buf[d + 20..d + 24].copy_from_slice(&0x8000_0020u32.to_le_bytes());
        // Level 2: id 1 -> 0x40
        buf[d + 0x20 + 14..d + 0x20 + 16].copy_from_slice(&1u16.to_le_bytes());
        buf[d + 0x20 + 16..d + 0x20 + 20].copy_from_slice(&1u32.to_le_bytes());
        buf[d + 0x20 + 20..d + 0x20 + 24].copy_from_slice(&0x8000_0040u32.to_le_bytes());
        // Level 3: lang 1033 -> data entry 0x60
        buf[d + 0x40 + 14..d + 0x40 + 16].copy_from_slice(&1u16.to_le_bytes());
        buf[d + 0x40 + 16..d + 0x40 + 20].copy_from_slice(&1033u32.to_le_bytes());
        buf[d + 0x40 + 20..d + 0x40 + 24].copy_from_slice(&0x60u32.to_le_bytes());
        // Data entry: RVA=0x1080, size=10
        buf[d + 0x60..d + 0x64].copy_from_slice(&0x1080u32.to_le_bytes());
        buf[d + 0x64..d + 0x68].copy_from_slice(&10u32.to_le_bytes());
        buf[d + 0x80..d + 0x8a].copy_from_slice(b"VERSION123");

        assert_eq!(extract_version_block_from_pe_bytes(&buf), Some(b"VERSION123".to_vec()));
    }
}
