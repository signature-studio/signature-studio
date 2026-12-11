//! Pure-Rust `#![no_std]` + `alloc` PNG, JPEG (baseline + progressive), and BMP decoder
//! producing straight 32-bit BGRA (`GUID_WICPixelFormat32bppBGRA`) for `windowscodecs.dll` (`ss_wic.c`).
//!
//! Zero external crates, zero `unsafe` in decoding logic, bounds-checked against oversized or
//! malformed inputs.

use alloc::vec;
use alloc::vec::Vec;

pub const IMG_FMT_PNG: u32 = 1;
pub const IMG_FMT_JPEG: u32 = 2;
pub const IMG_FMT_BMP: u32 = 3;

const MAX_DIM: u32 = 32_768;
const MAX_PIXELS: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct DecodedImage {
    pub width: u32,
    pub height: u32,
    pub format: u32,
    /// Top-down straight BGRA32 pixels (`width * height * 4` bytes).
    pub bgra: Vec<u8>,
}

/// Decodes a PNG, JPEG, or BMP byte slice into top-down BGRA32.
pub fn decode_image(data: &[u8]) -> Option<DecodedImage> {
    if data.len() >= 8 && &data[..8] == b"\x89PNG\r\n\x1a\n" {
        return decode_png(data);
    }
    if data.len() >= 2 && data[0] == 0xFF && data[1] == 0xD8 {
        return decode_jpeg(data);
    }
    if data.len() >= 54 && data[0] == b'B' && data[1] == b'M' {
        return decode_bmp(data);
    }
    None
}

fn check_dims(w: u32, h: u32) -> Option<(usize, usize)> {
    if w == 0 || h == 0 || w > MAX_DIM || h > MAX_DIM {
        return None;
    }
    let wu = w as usize;
    let hu = h as usize;
    let px = wu.checked_mul(hu)?;
    if px > MAX_PIXELS {
        return None;
    }
    px.checked_mul(4)?;
    Some((wu, hu))
}

// ============================================================================
// RFC 1950 (zlib) + RFC 1951 (DEFLATE)
// ============================================================================

struct DeflateBits<'a> {
    data: &'a [u8],
    pos: usize,
    buf: u64,
    nbits: u32,
}

impl<'a> DeflateBits<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            data,
            pos: 0,
            buf: 0,
            nbits: 0,
        }
    }

    #[inline]
    fn refill(&mut self) {
        while self.nbits <= 56 && self.pos < self.data.len() {
            self.buf |= (self.data[self.pos] as u64) << self.nbits;
            self.pos += 1;
            self.nbits += 8;
        }
    }

    #[inline]
    fn peek(&mut self, n: u32) -> Option<u32> {
        if self.nbits < n {
            self.refill();
            if self.nbits < n {
                return None;
            }
        }
        Some((self.buf & ((1u64 << n) - 1)) as u32)
    }

    #[inline]
    fn consume(&mut self, n: u32) {
        self.buf >>= n;
        self.nbits -= n;
    }

    #[inline]
    fn read_bits(&mut self, n: u32) -> Option<u32> {
        if n == 0 {
            return Some(0);
        }
        let v = self.peek(n)?;
        self.consume(n);
        Some(v)
    }

    fn align_byte(&mut self) {
        let drop = self.nbits & 7;
        self.buf >>= drop;
        self.nbits -= drop;
    }

    fn read_aligned_u16(&mut self) -> Option<u16> {
        let lo = self.read_bits(8)? as u16;
        let hi = self.read_bits(8)? as u16;
        Some(lo | (hi << 8))
    }
}

const HUFF_FAST_BITS: u32 = 9;
const HUFF_FAST_SIZE: usize = 1 << HUFF_FAST_BITS;

struct DeflateHuff {
    /// Entry: `(sym << 4) | len` when `len > 0` (len <= 9), or 0 when longer/invalid.
    fast: [u16; HUFF_FAST_SIZE],
    /// Sorted symbols for slow path (codes of length 1..=15).
    counts: [u16; 16],
    first_code: [u32; 16],
    first_sym: [u16; 16],
    syms: Vec<u16>,
}

fn bit_reverse(mut v: u32, bits: u32) -> u32 {
    let mut out = 0u32;
    for _ in 0..bits {
        out = (out << 1) | (v & 1);
        v >>= 1;
    }
    out
}

impl DeflateHuff {
    fn build(lengths: &[u8]) -> Option<Self> {
        let mut counts = [0u16; 16];
        for &l in lengths {
            if l > 15 {
                return None;
            }
            if l > 0 {
                counts[l as usize] = counts[l as usize].checked_add(1)?;
            }
        }
        let mut first_code = [0u32; 16];
        let mut first_sym = [0u16; 16];
        let mut code = 0u32;
        let mut total = 0u16;
        for bits in 1..=15usize {
            first_code[bits] = code;
            first_sym[bits] = total;
            let c = counts[bits] as u32;
            if code + c > (1u32 << bits) {
                return None;
            }
            code = (code + c) << 1;
            total = total.checked_add(counts[bits])?;
        }
        let mut syms = vec![0u16; total as usize];
        let mut next_sym = first_sym;
        let mut next_code = first_code;
        let mut fast = [0u16; HUFF_FAST_SIZE];
        for (sym, &len) in lengths.iter().enumerate() {
            if len == 0 {
                continue;
            }
            let l = len as usize;
            let idx = next_sym[l] as usize;
            syms[idx] = sym as u16;
            next_sym[l] += 1;
            let c = next_code[l];
            next_code[l] += 1;
            if len as u32 <= HUFF_FAST_BITS {
                let rev = bit_reverse(c, len as u32) as usize;
                let step = 1usize << len;
                let entry = ((sym as u16) << 4) | (len as u16);
                let mut p = rev;
                while p < HUFF_FAST_SIZE {
                    fast[p] = entry;
                    p += step;
                }
            }
        }
        Some(Self {
            fast,
            counts,
            first_code,
            first_sym,
            syms,
        })
    }

    #[inline]
    fn decode(&self, br: &mut DeflateBits<'_>) -> Option<u16> {
        br.refill();
        if br.nbits == 0 {
            return None;
        }
        let peek = (br.buf & ((HUFF_FAST_SIZE - 1) as u64)) as usize;
        let entry = self.fast[peek];
        let len = (entry & 0xF) as u32;
        if len != 0 && len <= br.nbits {
            br.consume(len);
            return Some(entry >> 4);
        }
        // Slow path: bit-by-bit up to 15 bits (LSB-first stream, MSB-first canonical code).
        let mut code = 0u32;
        for bits in 1..=15usize {
            let b = br.read_bits(1)?;
            code = (code << 1) | b;
            let cnt = self.counts[bits] as u32;
            let fc = self.first_code[bits];
            if code >= fc && code - fc < cnt {
                let idx = (self.first_sym[bits] as u32 + (code - fc)) as usize;
                return Some(self.syms[idx]);
            }
        }
        None
    }
}

fn fixed_huff_tables() -> Option<(DeflateHuff, DeflateHuff)> {
    let mut lit = [0u8; 288];
    lit[0..144].fill(8);
    lit[144..256].fill(9);
    lit[256..280].fill(7);
    lit[280..288].fill(8);
    let dist = [5u8; 32];
    Some((DeflateHuff::build(&lit)?, DeflateHuff::build(&dist)?))
}

fn zlib_decompress(src: &[u8], expected_max: usize) -> Option<Vec<u8>> {
    if src.len() < 6 {
        return None;
    }
    let cmf = src[0];
    let flg = src[1];
    if (cmf & 0x0F) != 8 {
        return None;
    }
    if !((cmf as u16) * 256 + flg as u16).is_multiple_of(31) {
        return None;
    }
    if (flg & 0x20) != 0 {
        // Preset dictionary not used in PNG.
        return None;
    }

    const LEN_BASE: [u16; 29] = [
        3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227,
        258,
    ];
    const LEN_EXTRA: [u8; 29] = [
        0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
    ];
    const DIST_BASE: [u16; 30] = [
        1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097,
        6145, 8193, 12289, 16385, 24577,
    ];
    const DIST_EXTRA: [u8; 30] = [
        0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
    ];
    const CL_ORDER: [usize; 19] = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

    let mut br = DeflateBits::new(&src[2..]);
    let mut out = Vec::with_capacity(expected_max.min(4 * 1024 * 1024));
    let mut fixed_cache: Option<(DeflateHuff, DeflateHuff)> = None;

    loop {
        let bfinal = br.read_bits(1)?;
        let btype = br.read_bits(2)?;
        match btype {
            0 => {
                br.align_byte();
                let len = br.read_aligned_u16()? as usize;
                let nlen = br.read_aligned_u16()?;
                if (len as u16) != !nlen {
                    return None;
                }
                if out.len().checked_add(len)? > expected_max {
                    return None;
                }
                for _ in 0..len {
                    out.push(br.read_bits(8)? as u8);
                }
            }
            1 | 2 => {
                let (dyn_lit, dyn_dist);
                let (lit_tab, dist_tab) = if btype == 1 {
                    if fixed_cache.is_none() {
                        fixed_cache = Some(fixed_huff_tables()?);
                    }
                    let pair = fixed_cache.as_ref()?;
                    (&pair.0, &pair.1)
                } else {
                    let hlit = br.read_bits(5)? as usize + 257;
                    let hdist = br.read_bits(5)? as usize + 1;
                    let hclen = br.read_bits(4)? as usize + 4;
                    if hlit > 286 || hdist > 30 {
                        return None;
                    }
                    let mut cl_lens = [0u8; 19];
                    for &slot in CL_ORDER.iter().take(hclen) {
                        cl_lens[slot] = br.read_bits(3)? as u8;
                    }
                    let cl_tab = DeflateHuff::build(&cl_lens)?;
                    let total = hlit + hdist;
                    let mut lens = Vec::with_capacity(total);
                    while lens.len() < total {
                        let sym = cl_tab.decode(&mut br)?;
                        match sym {
                            0..=15 => lens.push(sym as u8),
                            16 => {
                                let prev = *lens.last()?;
                                let rep = br.read_bits(2)? as usize + 3;
                                if lens.len() + rep > total {
                                    return None;
                                }
                                lens.resize(lens.len() + rep, prev);
                            }
                            17 => {
                                let rep = br.read_bits(3)? as usize + 3;
                                if lens.len() + rep > total {
                                    return None;
                                }
                                lens.resize(lens.len() + rep, 0);
                            }
                            18 => {
                                let rep = br.read_bits(7)? as usize + 11;
                                if lens.len() + rep > total {
                                    return None;
                                }
                                lens.resize(lens.len() + rep, 0);
                            }
                            _ => return None,
                        }
                    }
                    dyn_lit = DeflateHuff::build(&lens[..hlit])?;
                    dyn_dist = DeflateHuff::build(&lens[hlit..])?;
                    (&dyn_lit, &dyn_dist)
                };

                loop {
                    let sym = lit_tab.decode(&mut br)?;
                    if sym < 256 {
                        if out.len() >= expected_max {
                            return None;
                        }
                        out.push(sym as u8);
                    } else if sym == 256 {
                        break;
                    } else {
                        let lidx = (sym as usize).checked_sub(257)?;
                        if lidx >= 29 {
                            return None;
                        }
                        let extra = LEN_EXTRA[lidx] as u32;
                        let length = LEN_BASE[lidx] as usize + br.read_bits(extra)? as usize;
                        let dsym = dist_tab.decode(&mut br)? as usize;
                        if dsym >= 30 {
                            return None;
                        }
                        let dextra = DIST_EXTRA[dsym] as u32;
                        let dist = DIST_BASE[dsym] as usize + br.read_bits(dextra)? as usize;
                        if dist == 0 || dist > out.len() || out.len().checked_add(length)? > expected_max {
                            return None;
                        }
                        let mut src_pos = out.len() - dist;
                        if dist >= length {
                            out.extend_from_within(src_pos..src_pos + length);
                        } else {
                            out.reserve(length);
                            for _ in 0..length {
                                let b = out[src_pos];
                                out.push(b);
                                src_pos += 1;
                            }
                        }
                    }
                }
            }
            _ => return None,
        }
        if bfinal != 0 {
            break;
        }
    }
    Some(out)
}

// ============================================================================
// PNG Decoder
// ============================================================================

#[inline]
fn paeth(a: u8, b: u8, c: u8) -> u8 {
    let p = a as i32 + b as i32 - c as i32;
    let pa = (p - a as i32).abs();
    let pb = (p - b as i32).abs();
    let pc = (p - c as i32).abs();
    if pa <= pb && pa <= pc {
        a
    } else if pb <= pc {
        b
    } else {
        c
    }
}

fn unfilter_scanline(ftype: u8, cur: &mut [u8], prev: &[u8], bpp: usize) -> Option<()> {
    match ftype {
        0 => {}
        1 => {
            for i in bpp..cur.len() {
                cur[i] = cur[i].wrapping_add(cur[i - bpp]);
            }
        }
        2 => {
            for (c, &p) in cur.iter_mut().zip(prev.iter()) {
                *c = c.wrapping_add(p);
            }
        }
        3 => {
            for i in 0..cur.len() {
                let a = if i >= bpp { cur[i - bpp] as u16 } else { 0 };
                let b = prev[i] as u16;
                cur[i] = cur[i].wrapping_add(((a + b) >> 1) as u8);
            }
        }
        4 => {
            for i in 0..cur.len() {
                let a = if i >= bpp { cur[i - bpp] } else { 0 };
                let b = prev[i];
                let c = if i >= bpp { prev[i - bpp] } else { 0 };
                cur[i] = cur[i].wrapping_add(paeth(a, b, c));
            }
        }
        _ => return None,
    }
    Some(())
}

#[allow(clippy::too_many_arguments)]
fn png_row_to_bgra(
    row: &[u8],
    pw: usize,
    color_type: u8,
    bit_depth: u8,
    plte: &[[u8; 3]],
    trns: &[u8],
    out: &mut [u8],
    x_start: usize,
    x_step: usize,
) -> Option<()> {
    let scale_gray = |v: u8, bd: u8| -> u8 {
        match bd {
            1 => {
                if v != 0 {
                    255
                } else {
                    0
                }
            }
            2 => v * 85,
            4 => v * 17,
            _ => v,
        }
    };

    for px in 0..pw {
        let dx = (x_start + px * x_step) * 4;
        let (r, g, b, a) = match (color_type, bit_depth) {
            (6, 8) => {
                let o = px * 4;
                (row[o], row[o + 1], row[o + 2], row[o + 3])
            }
            (6, 16) => {
                let o = px * 8;
                (row[o], row[o + 2], row[o + 4], row[o + 6])
            }
            (2, 8) => {
                let o = px * 3;
                let (r, g, b) = (row[o], row[o + 1], row[o + 2]);
                let a = if trns.len() >= 6
                    && r as u16 == u16::from_be_bytes([trns[0], trns[1]])
                    && g as u16 == u16::from_be_bytes([trns[2], trns[3]])
                    && b as u16 == u16::from_be_bytes([trns[4], trns[5]])
                {
                    0
                } else {
                    255
                };
                (r, g, b, a)
            }
            (2, 16) => {
                let o = px * 6;
                let r16 = u16::from_be_bytes([row[o], row[o + 1]]);
                let g16 = u16::from_be_bytes([row[o + 2], row[o + 3]]);
                let b16 = u16::from_be_bytes([row[o + 4], row[o + 5]]);
                let a = if trns.len() >= 6
                    && r16 == u16::from_be_bytes([trns[0], trns[1]])
                    && g16 == u16::from_be_bytes([trns[2], trns[3]])
                    && b16 == u16::from_be_bytes([trns[4], trns[5]])
                {
                    0
                } else {
                    255
                };
                ((r16 >> 8) as u8, (g16 >> 8) as u8, (b16 >> 8) as u8, a)
            }
            (4, 8) => {
                let o = px * 2;
                let y = row[o];
                (y, y, y, row[o + 1])
            }
            (4, 16) => {
                let o = px * 4;
                let y = row[o];
                (y, y, y, row[o + 2])
            }
            (0, 8) => {
                let y = row[px];
                let a = if trns.len() >= 2 && y as u16 == u16::from_be_bytes([trns[0], trns[1]]) {
                    0
                } else {
                    255
                };
                (y, y, y, a)
            }
            (0, 16) => {
                let o = px * 2;
                let y16 = u16::from_be_bytes([row[o], row[o + 1]]);
                let a = if trns.len() >= 2 && y16 == u16::from_be_bytes([trns[0], trns[1]]) {
                    0
                } else {
                    255
                };
                let y = (y16 >> 8) as u8;
                (y, y, y, a)
            }
            (0, bd @ (1 | 2 | 4)) => {
                let ppb = 8 / bd as usize;
                let shift = 8 - bd as usize * ((px % ppb) + 1);
                let mask = (1u8 << bd) - 1;
                let raw = (row[px / ppb] >> shift) & mask;
                let a = if trns.len() >= 2 && raw as u16 == u16::from_be_bytes([trns[0], trns[1]]) {
                    0
                } else {
                    255
                };
                let y = scale_gray(raw, bd);
                (y, y, y, a)
            }
            (3, bd @ (1 | 2 | 4 | 8)) => {
                let idx = if bd == 8 {
                    row[px] as usize
                } else {
                    let ppb = 8 / bd as usize;
                    let shift = 8 - bd as usize * ((px % ppb) + 1);
                    let mask = (1u8 << bd) - 1;
                    ((row[px / ppb] >> shift) & mask) as usize
                };
                let rgb = *plte.get(idx)?;
                let a = trns.get(idx).copied().unwrap_or(255);
                (rgb[0], rgb[1], rgb[2], a)
            }
            _ => return None,
        };
        out[dx] = b;
        out[dx + 1] = g;
        out[dx + 2] = r;
        out[dx + 3] = a;
    }
    Some(())
}

fn decode_png(data: &[u8]) -> Option<DecodedImage> {
    let mut pos = 8usize;
    let mut width = 0u32;
    let mut height = 0u32;
    let mut bit_depth = 0u8;
    let mut color_type = 0u8;
    let mut interlace = 0u8;
    let mut seen_ihdr = false;
    let mut plte: Vec<[u8; 3]> = Vec::new();
    let mut trns: Vec<u8> = Vec::new();
    let mut idat = Vec::new();

    while pos + 12 <= data.len() {
        let clen = u32::from_be_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]) as usize;
        let ctype = &data[pos + 4..pos + 8];
        let body_start = pos + 8;
        let body_end = body_start.checked_add(clen)?;
        let next_pos = body_end.checked_add(4)?;
        if next_pos > data.len() {
            return None;
        }
        let body = &data[body_start..body_end];
        match ctype {
            b"IHDR" => {
                if clen < 13 || seen_ihdr {
                    return None;
                }
                width = u32::from_be_bytes([body[0], body[1], body[2], body[3]]);
                height = u32::from_be_bytes([body[4], body[5], body[6], body[7]]);
                bit_depth = body[8];
                color_type = body[9];
                if body[10] != 0 || body[11] != 0 {
                    return None;
                }
                interlace = body[12];
                if interlace > 1 {
                    return None;
                }
                seen_ihdr = true;
            }
            b"PLTE" => {
                if !clen.is_multiple_of(3) || clen > 256 * 3 {
                    return None;
                }
                plte.clear();
                for &[r, g, b] in body.as_chunks::<3>().0 {
                    plte.push([r, g, b]);
                }
            }
            b"tRNS" => {
                trns.clear();
                trns.extend_from_slice(body);
            }
            b"IDAT" => {
                idat.extend_from_slice(body);
            }
            b"IEND" => break,
            _ => {}
        }
        pos = next_pos;
    }

    if !seen_ihdr || idat.is_empty() {
        return None;
    }
    let (w, h) = check_dims(width, height)?;
    let channels: usize = match color_type {
        0 => 1,
        2 => 3,
        3 => 1,
        4 => 2,
        6 => 4,
        _ => return None,
    };
    let valid_bd = match color_type {
        0 => matches!(bit_depth, 1 | 2 | 4 | 8 | 16),
        2 | 4 | 6 => matches!(bit_depth, 8 | 16),
        3 => matches!(bit_depth, 1 | 2 | 4 | 8),
        _ => false,
    };
    if !valid_bd {
        return None;
    }
    let bits_per_pixel = channels * bit_depth as usize;
    let filter_bpp = bits_per_pixel.div_ceil(8);

    let pass_row_bytes = |pw: usize| -> Option<usize> { pw.checked_mul(bits_per_pixel).map(|b| b.div_ceil(8)) };

    const ADAM7_X0: [usize; 7] = [0, 4, 0, 2, 0, 1, 0];
    const ADAM7_Y0: [usize; 7] = [0, 0, 4, 0, 2, 0, 1];
    const ADAM7_DX: [usize; 7] = [8, 8, 4, 4, 2, 2, 1];
    const ADAM7_DY: [usize; 7] = [8, 8, 8, 4, 4, 2, 2];

    let raw_expected = if interlace == 0 {
        let rb = pass_row_bytes(w)?;
        h.checked_mul(rb.checked_add(1)?)?
    } else {
        let mut tot = 0usize;
        for p in 0..7 {
            if w > ADAM7_X0[p] && h > ADAM7_Y0[p] {
                let pw = (w - ADAM7_X0[p]).div_ceil(ADAM7_DX[p]);
                let ph = (h - ADAM7_Y0[p]).div_ceil(ADAM7_DY[p]);
                let rb = pass_row_bytes(pw)?;
                tot = tot.checked_add(ph.checked_mul(rb.checked_add(1)?)?)?;
            }
        }
        tot
    };

    let raw = zlib_decompress(&idat, raw_expected.checked_add(64)?)?;
    if raw.len() < raw_expected {
        return None;
    }

    let mut bgra = vec![0u8; w * h * 4];
    if interlace == 0 {
        let rb = pass_row_bytes(w)?;
        let mut prev = vec![0u8; rb];
        let mut cur = vec![0u8; rb];
        let mut off = 0usize;
        for y in 0..h {
            let ftype = raw[off];
            off += 1;
            cur.copy_from_slice(&raw[off..off + rb]);
            off += rb;
            unfilter_scanline(ftype, &mut cur, &prev, filter_bpp)?;
            let row_out = &mut bgra[y * w * 4..(y + 1) * w * 4];
            png_row_to_bgra(&cur, w, color_type, bit_depth, &plte, &trns, row_out, 0, 1)?;
            core::mem::swap(&mut prev, &mut cur);
        }
    } else {
        let mut off = 0usize;
        for p in 0..7 {
            if w <= ADAM7_X0[p] || h <= ADAM7_Y0[p] {
                continue;
            }
            let pw = (w - ADAM7_X0[p]).div_ceil(ADAM7_DX[p]);
            let ph = (h - ADAM7_Y0[p]).div_ceil(ADAM7_DY[p]);
            let rb = pass_row_bytes(pw)?;
            let mut prev = vec![0u8; rb];
            let mut cur = vec![0u8; rb];
            for py in 0..ph {
                let ftype = raw[off];
                off += 1;
                cur.copy_from_slice(&raw[off..off + rb]);
                off += rb;
                unfilter_scanline(ftype, &mut cur, &prev, filter_bpp)?;
                let y = ADAM7_Y0[p] + py * ADAM7_DY[p];
                let row_out = &mut bgra[y * w * 4..(y + 1) * w * 4];
                png_row_to_bgra(
                    &cur,
                    pw,
                    color_type,
                    bit_depth,
                    &plte,
                    &trns,
                    row_out,
                    ADAM7_X0[p],
                    ADAM7_DX[p],
                )?;
                core::mem::swap(&mut prev, &mut cur);
            }
        }
    }

    Some(DecodedImage {
        width,
        height,
        format: IMG_FMT_PNG,
        bgra,
    })
}

// ============================================================================
// JPEG Decoder (SOF0 Baseline, SOF1 Extended, SOF2 Progressive)
// ============================================================================

const JPG_ZIGZAG: [usize; 64] = [
    0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21,
    28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54,
    47, 55, 62, 63,
];

#[derive(Clone)]
struct JpgHuff {
    /// Fast 8-bit lookup: `(sym << 4) | len` (0 = slow path).
    fast: [u16; 256],
    max_code: [i32; 17],
    val_offset: [i32; 17],
    vals: [u8; 256],
    valid: bool,
}

impl Default for JpgHuff {
    fn default() -> Self {
        Self {
            fast: [0; 256],
            max_code: [-1; 17],
            val_offset: [0; 17],
            vals: [0; 256],
            valid: false,
        }
    }
}

impl JpgHuff {
    fn build(counts: &[u8; 16], symbols: &[u8]) -> Option<Self> {
        let mut h = Self {
            valid: true,
            ..Self::default()
        };
        if symbols.len() > 256 {
            return None;
        }
        h.vals[..symbols.len()].copy_from_slice(symbols);
        let mut code = 0i32;
        let mut k = 0usize;
        for bits in 1..=16usize {
            let cnt = counts[bits - 1] as usize;
            if cnt == 0 {
                h.max_code[bits] = -1;
            } else {
                h.val_offset[bits] = (k as i32) - code;
                if bits <= 8 {
                    let shift = 8 - bits;
                    for i in 0..cnt {
                        let c = (code + i as i32) as usize;
                        let sym = symbols[k + i] as u16;
                        let entry = (sym << 4) | (bits as u16);
                        let start = c << shift;
                        let end = (c + 1) << shift;
                        if end > h.fast.len() {
                            return None;
                        }
                        h.fast[start..end].fill(entry);
                    }
                }
                code += cnt as i32;
                k += cnt;
                h.max_code[bits] = code - 1;
            }
            code <<= 1;
        }
        Some(h)
    }
}

struct JpgBitReader<'a> {
    data: &'a [u8],
    pos: usize,
    buf: u32,
    nbits: u32,
    marker: u8,
}

impl<'a> JpgBitReader<'a> {
    fn new(data: &'a [u8], pos: usize) -> Self {
        Self {
            data,
            pos,
            buf: 0,
            nbits: 0,
            marker: 0,
        }
    }

    #[inline]
    fn fill(&mut self) {
        while self.nbits <= 24 {
            if self.marker != 0 || self.pos >= self.data.len() {
                self.buf <<= 8;
                self.nbits += 8;
                continue;
            }
            let b = self.data[self.pos];
            self.pos += 1;
            if b == 0xFF {
                while self.pos < self.data.len() && self.data[self.pos] == 0xFF {
                    self.pos += 1;
                }
                if self.pos >= self.data.len() {
                    self.marker = 0xD9;
                    self.buf <<= 8;
                    self.nbits += 8;
                    continue;
                }
                let next = self.data[self.pos];
                self.pos += 1;
                if next == 0x00 {
                    self.buf = (self.buf << 8) | 0xFF;
                    self.nbits += 8;
                } else {
                    self.marker = next;
                    self.buf <<= 8;
                    self.nbits += 8;
                }
            } else {
                self.buf = (self.buf << 8) | (b as u32);
                self.nbits += 8;
            }
        }
    }

    #[inline]
    fn get_bits(&mut self, n: u32) -> u32 {
        if n == 0 {
            return 0;
        }
        if self.nbits < n {
            self.fill();
        }
        self.nbits -= n;
        (self.buf >> self.nbits) & ((1u32 << n) - 1)
    }

    #[inline]
    fn decode_huff(&mut self, h: &JpgHuff) -> Option<u8> {
        if self.nbits < 16 {
            self.fill();
        }
        let top8 = ((self.buf >> (self.nbits - 8)) & 0xFF) as usize;
        let fast = h.fast[top8];
        if fast != 0 {
            let len = (fast & 0xF) as u32;
            self.nbits -= len;
            return Some((fast >> 4) as u8);
        }
        let mut code = 0i32;
        for bits in 1..=16usize {
            code = (code << 1) | (self.get_bits(1) as i32);
            if code <= h.max_code[bits] {
                let idx = (code + h.val_offset[bits]) as usize;
                return h.vals.get(idx).copied();
            }
        }
        None
    }

    #[inline]
    fn receive_extend(&mut self, nbits: u32) -> Option<i32> {
        if nbits == 0 {
            return Some(0);
        }
        if nbits > 15 {
            return None;
        }
        let v = self.get_bits(nbits) as i32;
        let vt = 1i32 << (nbits - 1);
        Some(if v < vt { v - ((1i32 << nbits) - 1) } else { v })
    }

    fn consume_restart(&mut self) {
        self.buf = 0;
        self.nbits = 0;
        if (0xD0..=0xD7).contains(&self.marker) {
            self.marker = 0;
            return;
        }
        while self.pos + 1 < self.data.len() {
            if self.data[self.pos] == 0xFF {
                let m = self.data[self.pos + 1];
                if (0xD0..=0xD7).contains(&m) {
                    self.pos += 2;
                    self.marker = 0;
                    return;
                }
                if m != 0x00 && m != 0xFF {
                    self.marker = m;
                    return;
                }
            }
            self.pos += 1;
        }
    }

    fn sync_to_next_marker(&self) -> usize {
        if self.marker != 0 && self.pos >= 2 {
            return self.pos - 2;
        }
        let mut p = self.pos;
        while p + 1 < self.data.len() {
            if self.data[p] == 0xFF && self.data[p + 1] != 0x00 && self.data[p + 1] != 0xFF {
                return p;
            }
            p += 1;
        }
        self.data.len()
    }
}

/// Separable integer 8x8 2D IDCT (12-bit fixed-point cosine multipliers, matching stb_image/libjpeg).
#[inline]
fn jpg_idct_block(coeffs: &[i16; 64], quant: &[u16; 64], out: &mut [u8; 64]) {
    #[inline]
    fn f2f(x: i32) -> i32 {
        x
    }
    const C0: i32 = 2217; // 0.5411961 * 4096
    const C1: i32 = 4816; // 1.1758756 * 4096
    const C2: i32 = -7568; // -1.8477591 * 4096
    const C3: i32 = 3135; // 0.7653669 * 4096
    const C4: i32 = 1223; // 0.2986313 * 4096
    const C5: i32 = 8410; // 2.0531199 * 4096
    const C6: i32 = 12586; // 3.0727110 * 4096
    const C7: i32 = 6149; // 1.5013211 * 4096
    const C8: i32 = -3686; // -0.8999762 * 4096
    const C9: i32 = -10498; // -2.5629154 * 4096
    const C10: i32 = -8035; // -1.9615706 * 4096
    const C11: i32 = -1598; // -0.3901806 * 4096

    // A valid 8-bit JPEG dequantizes to within about +-1152 (|F(u,v)| <= 1024 plus half a quantizer step), so the clamp leaves real
    // images unchanged. It bounds the fixed-point sums below for crafted input: no overflow panic in debug, no silent wrap in release.
    let dq = |i: usize| ((coeffs[i] as i32) * (quant[i] as i32)).clamp(-2048, 2047);
    let mut tmp = [0i32; 64];
    for c in 0..8 {
        let s0 = dq(c);
        let s1 = dq(8 + c);
        let s2 = dq(16 + c);
        let s3 = dq(24 + c);
        let s4 = dq(32 + c);
        let s5 = dq(40 + c);
        let s6 = dq(48 + c);
        let s7 = dq(56 + c);

        if s1 == 0 && s2 == 0 && s3 == 0 && s4 == 0 && s5 == 0 && s6 == 0 && s7 == 0 {
            let dc = s0 << 2;
            for row in tmp.as_chunks_mut::<8>().0 {
                row[c] = dc;
            }
            continue;
        }

        let p1 = (s2 + s6) * f2f(C0);
        let t2 = p1 + s6 * f2f(C2);
        let t3 = p1 + s2 * f2f(C3);
        let t0 = (s0 + s4) << 12;
        let t1 = (s0 - s4) << 12;
        let x0 = t0 + t3 + 512;
        let x3 = t0 - t3 + 512;
        let x1 = t1 + t2 + 512;
        let x2 = t1 - t2 + 512;

        let mut o0 = s7;
        let mut o1 = s5;
        let mut o2 = s3;
        let mut o3 = s1;
        let p1 = o0 + o3;
        let p2 = o1 + o2;
        let p3 = o0 + o2;
        let p4 = o1 + o3;
        let p5 = (p3 + p4) * f2f(C1);
        o0 *= f2f(C4);
        o1 *= f2f(C5);
        o2 *= f2f(C6);
        o3 *= f2f(C7);
        let m1 = p1 * f2f(C8);
        let m2 = p2 * f2f(C9);
        let m3 = p5 + p3 * f2f(C10);
        let m4 = p5 + p4 * f2f(C11);
        o0 += m1 + m3;
        o1 += m2 + m4;
        o2 += m2 + m3;
        o3 += m1 + m4;

        tmp[c] = (x0 + o3) >> 10;
        tmp[56 + c] = (x0 - o3) >> 10;
        tmp[8 + c] = (x1 + o2) >> 10;
        tmp[48 + c] = (x1 - o2) >> 10;
        tmp[16 + c] = (x2 + o1) >> 10;
        tmp[40 + c] = (x2 - o1) >> 10;
        tmp[24 + c] = (x3 + o0) >> 10;
        tmp[32 + c] = (x3 - o0) >> 10;
    }

    for r in 0..8 {
        let row = &tmp[r * 8..r * 8 + 8];
        let p1 = (row[2] + row[6]) * f2f(C0);
        let t2 = p1 + row[6] * f2f(C2);
        let t3 = p1 + row[2] * f2f(C3);
        let t0 = (row[0] + row[4]) << 12;
        let t1 = (row[0] - row[4]) << 12;
        let x0 = t0 + t3 + 65536 + (128 << 17);
        let x3 = t0 - t3 + 65536 + (128 << 17);
        let x1 = t1 + t2 + 65536 + (128 << 17);
        let x2 = t1 - t2 + 65536 + (128 << 17);

        let mut o0 = row[7];
        let mut o1 = row[5];
        let mut o2 = row[3];
        let mut o3 = row[1];
        let p1 = o0 + o3;
        let p2 = o1 + o2;
        let p3 = o0 + o2;
        let p4 = o1 + o3;
        let p5 = (p3 + p4) * f2f(C1);
        o0 *= f2f(C4);
        o1 *= f2f(C5);
        o2 *= f2f(C6);
        o3 *= f2f(C7);
        let m1 = p1 * f2f(C8);
        let m2 = p2 * f2f(C9);
        let m3 = p5 + p3 * f2f(C10);
        let m4 = p5 + p4 * f2f(C11);
        o0 += m1 + m3;
        o1 += m2 + m4;
        o2 += m2 + m3;
        o3 += m1 + m4;

        let clamp = |v: i32| -> u8 { (v >> 17).clamp(0, 255) as u8 };
        let dst = &mut out[r * 8..r * 8 + 8];
        dst[0] = clamp(x0 + o3);
        dst[7] = clamp(x0 - o3);
        dst[1] = clamp(x1 + o2);
        dst[6] = clamp(x1 - o2);
        dst[2] = clamp(x2 + o1);
        dst[5] = clamp(x2 - o1);
        dst[3] = clamp(x3 + o0);
        dst[4] = clamp(x3 - o0);
    }
}

#[derive(Clone, Default)]
struct JpgComp {
    id: u8,
    h: usize,
    v: usize,
    tq: usize,
    blocks_w: usize,
    blocks_h: usize,
    coeffs: Vec<[i16; 64]>,
    pixels: Vec<u8>,
    stride: usize,
}

fn decode_jpeg(data: &[u8]) -> Option<DecodedImage> {
    let mut pos = 2usize;
    let mut quants = [[0u16; 64]; 4];
    let mut quant_valid = [false; 4];
    let mut dc_huff: [JpgHuff; 4] = core::array::from_fn(|_| JpgHuff::default());
    let mut ac_huff: [JpgHuff; 4] = core::array::from_fn(|_| JpgHuff::default());
    let mut restart_interval = 0usize;
    let mut adobe_transform: Option<u8> = None;

    let mut width = 0u32;
    let mut height = 0u32;
    let mut progressive = false;
    let mut comps: Vec<JpgComp> = Vec::new();
    let mut h_max = 1usize;
    let mut v_max = 1usize;
    let mut mcu_w = 0usize;
    let mut mcu_h = 0usize;
    let mut seen_sof = false;
    let mut seen_sos = false;

    while pos + 1 < data.len() {
        while pos < data.len() && data[pos] != 0xFF {
            pos += 1;
        }
        while pos < data.len() && data[pos] == 0xFF {
            pos += 1;
        }
        if pos >= data.len() {
            break;
        }
        let marker = data[pos];
        pos += 1;
        if marker == 0xD9 {
            break;
        }
        if marker == 0x00 || marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
            continue;
        }
        if pos + 2 > data.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([data[pos], data[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > data.len() {
            return None;
        }
        let seg = &data[pos + 2..pos + seg_len];
        pos += seg_len;

        match marker {
            0xDB => {
                // DQT
                let mut i = 0usize;
                while i < seg.len() {
                    let pq_tq = seg[i];
                    i += 1;
                    let pq = pq_tq >> 4;
                    let tq = (pq_tq & 0x0F) as usize;
                    if tq >= 4 {
                        return None;
                    }
                    if pq == 0 {
                        if i + 64 > seg.len() {
                            return None;
                        }
                        for &zz in &JPG_ZIGZAG {
                            quants[tq][zz] = seg[i] as u16;
                            i += 1;
                        }
                    } else if pq == 1 {
                        if i + 128 > seg.len() {
                            return None;
                        }
                        for &zz in &JPG_ZIGZAG {
                            quants[tq][zz] = u16::from_be_bytes([seg[i], seg[i + 1]]);
                            i += 2;
                        }
                    } else {
                        return None;
                    }
                    quant_valid[tq] = true;
                }
            }
            0xC4 => {
                // DHT
                let mut i = 0usize;
                while i < seg.len() {
                    if i + 17 > seg.len() {
                        return None;
                    }
                    let tc_th = seg[i];
                    let tc = tc_th >> 4;
                    let th = (tc_th & 0x0F) as usize;
                    if th >= 4 || tc > 1 {
                        return None;
                    }
                    let mut counts = [0u8; 16];
                    counts.copy_from_slice(&seg[i + 1..i + 17]);
                    let total: usize = counts.iter().map(|&c| c as usize).sum();
                    i += 17;
                    if i + total > seg.len() {
                        return None;
                    }
                    let table = JpgHuff::build(&counts, &seg[i..i + total])?;
                    i += total;
                    if tc == 0 {
                        dc_huff[th] = table;
                    } else {
                        ac_huff[th] = table;
                    }
                }
            }
            0xDD => {
                // DRI
                if seg.len() >= 2 {
                    restart_interval = u16::from_be_bytes([seg[0], seg[1]]) as usize;
                }
            }
            0xEE => {
                // APP14 Adobe
                if seg.len() >= 12 && &seg[..5] == b"Adobe" {
                    adobe_transform = Some(seg[11]);
                }
            }
            0xC0..=0xC2 => {
                // SOF0 / SOF1 / SOF2
                if seg.len() < 6 || seen_sof {
                    return None;
                }
                let precision = seg[0];
                if precision != 8 {
                    return None;
                }
                height = u16::from_be_bytes([seg[1], seg[2]]) as u32;
                width = u16::from_be_bytes([seg[3], seg[4]]) as u32;
                let (w, h) = check_dims(width, height)?;
                let nf = seg[5] as usize;
                if nf == 0 || nf > 4 || seg.len() < 6 + nf * 3 {
                    return None;
                }
                progressive = marker == 0xC2;
                h_max = 1;
                v_max = 1;
                comps.clear();
                for i in 0..nf {
                    let id = seg[6 + i * 3];
                    let hv = seg[7 + i * 3];
                    let tq = seg[8 + i * 3] as usize;
                    let hs = (hv >> 4) as usize;
                    let vs = (hv & 0x0F) as usize;
                    if hs == 0 || vs == 0 || hs > 4 || vs > 4 || tq >= 4 {
                        return None;
                    }
                    h_max = h_max.max(hs);
                    v_max = v_max.max(vs);
                    comps.push(JpgComp {
                        id,
                        h: hs,
                        v: vs,
                        tq,
                        ..JpgComp::default()
                    });
                }
                mcu_w = w.div_ceil(h_max * 8);
                mcu_h = h.div_ceil(v_max * 8);
                for c in &mut comps {
                    c.blocks_w = mcu_w * c.h;
                    c.blocks_h = mcu_h * c.v;
                    c.stride = c.blocks_w * 8;
                    if progressive {
                        let nb = c.blocks_w.checked_mul(c.blocks_h)?;
                        c.coeffs = vec![[0i16; 64]; nb];
                    } else {
                        let bytes = c.stride.checked_mul(c.blocks_h * 8)?;
                        c.pixels = vec![0u8; bytes];
                    }
                }
                seen_sof = true;
            }
            0xDA => {
                // SOS
                if !seen_sof || seg.is_empty() {
                    return None;
                }
                let ns = seg[0] as usize;
                if ns == 0 || ns > comps.len() || seg.len() < 1 + ns * 2 + 3 {
                    return None;
                }
                let mut scan_comps = Vec::with_capacity(ns);
                for i in 0..ns {
                    let cid = seg[1 + i * 2];
                    let td_ta = seg[2 + i * 2];
                    let td = (td_ta >> 4) as usize;
                    let ta = (td_ta & 0x0F) as usize;
                    if td >= 4 || ta >= 4 {
                        return None;
                    }
                    let cidx = comps.iter().position(|c| c.id == cid)?;
                    scan_comps.push((cidx, td, ta));
                }
                let ss = seg[1 + ns * 2] as usize;
                let se = seg[2 + ns * 2] as usize;
                let ah_al = seg[3 + ns * 2];
                let ah = (ah_al >> 4) as u32;
                let al = (ah_al & 0x0F) as u32;
                if ss > se || se >= 64 {
                    return None;
                }

                let mut br = JpgBitReader::new(data, pos);
                let mut dc_pred = [0i32; 4];
                let mut mcu_left = restart_interval;
                let mut eobrun = 0u32;

                if !progressive {
                    for &(cidx, td, ta) in &scan_comps {
                        if !dc_huff[td].valid || !ac_huff[ta].valid || !quant_valid[comps[cidx].tq] {
                            return None;
                        }
                    }
                    // ITU-T T.81 A.2.2: a non-interleaved scan visits the component's own block grid in raster order (one block per MCU).
                    let single = ns == 1;
                    let (scan_mw, scan_mh) = if single {
                        let c = &comps[scan_comps[0].0];
                        (
                            ((width as usize) * c.h).div_ceil(h_max * 8),
                            ((height as usize) * c.v).div_ceil(v_max * 8),
                        )
                    } else {
                        (mcu_w, mcu_h)
                    };
                    for my in 0..scan_mh {
                        for mx in 0..scan_mw {
                            for &(cidx, td, ta) in &scan_comps {
                                let (ch, cv) = if single { (1, 1) } else { (comps[cidx].h, comps[cidx].v) };
                                let tq = comps[cidx].tq;
                                let stride = comps[cidx].stride;
                                for bv in 0..cv {
                                    for bh in 0..ch {
                                        let mut block = [0i16; 64];
                                        let s = br.decode_huff(&dc_huff[td])?;
                                        let diff = br.receive_extend(s as u32)?;
                                        dc_pred[cidx] = dc_pred[cidx].wrapping_add(diff);
                                        block[0] = dc_pred[cidx] as i16;
                                        let mut k = 1usize;
                                        while k < 64 {
                                            let rs = br.decode_huff(&ac_huff[ta])?;
                                            let r = (rs >> 4) as usize;
                                            let s = (rs & 0x0F) as u32;
                                            if s == 0 {
                                                if r == 15 {
                                                    k += 16;
                                                } else {
                                                    break;
                                                }
                                            } else {
                                                k += r;
                                                if k >= 64 {
                                                    break;
                                                }
                                                block[JPG_ZIGZAG[k]] = br.receive_extend(s)? as i16;
                                                k += 1;
                                            }
                                        }
                                        let mut pix = [0u8; 64];
                                        jpg_idct_block(&block, &quants[tq], &mut pix);
                                        let bx = (mx * ch + bh) * 8;
                                        let by = (my * cv + bv) * 8;
                                        let dst = &mut comps[cidx].pixels;
                                        for row in 0..8 {
                                            let off = (by + row) * stride + bx;
                                            dst[off..off + 8].copy_from_slice(&pix[row * 8..row * 8 + 8]);
                                        }
                                    }
                                }
                            }
                            if restart_interval > 0 {
                                mcu_left -= 1;
                                if mcu_left == 0 && !(mx + 1 == scan_mw && my + 1 == scan_mh) {
                                    br.consume_restart();
                                    dc_pred = [0; 4];
                                    mcu_left = restart_interval;
                                }
                            }
                        }
                    }
                } else if ns == 1 && ss > 0 {
                    // Progressive AC scan (single component).
                    let (cidx, _td, ta) = scan_comps[0];
                    if !ac_huff[ta].valid {
                        return None;
                    }
                    let bw = ((width as usize) * comps[cidx].h).div_ceil(h_max * 8);
                    let bh_cnt = ((height as usize) * comps[cidx].v).div_ceil(v_max * 8);
                    let full_bw = comps[cidx].blocks_w;
                    let mut left = restart_interval;
                    for by in 0..bh_cnt {
                        for bx in 0..bw {
                            let blk = &mut comps[cidx].coeffs[by * full_bw + bx];
                            if ah == 0 {
                                // AC first scan
                                if eobrun > 0 {
                                    eobrun -= 1;
                                } else {
                                    let mut k = ss;
                                    while k <= se {
                                        let rs = br.decode_huff(&ac_huff[ta])?;
                                        let r = (rs >> 4) as usize;
                                        let s = (rs & 0x0F) as u32;
                                        if s == 0 {
                                            if r == 15 {
                                                k += 16;
                                            } else {
                                                eobrun = (1u32 << r) + br.get_bits(r as u32) - 1;
                                                break;
                                            }
                                        } else {
                                            k += r;
                                            if k > se {
                                                break;
                                            }
                                            blk[JPG_ZIGZAG[k]] = (br.receive_extend(s)? << al) as i16;
                                            k += 1;
                                        }
                                    }
                                }
                            } else {
                                // AC successive approximation refine scan
                                let bit = 1i16 << al;
                                let mut k = ss;
                                if eobrun == 0 {
                                    while k <= se {
                                        let rs = br.decode_huff(&ac_huff[ta])?;
                                        let mut r = (rs >> 4) as usize;
                                        let s = (rs & 0x0F) as u32;
                                        let new_val = if s != 0 {
                                            if s != 1 {
                                                return None;
                                            }
                                            if br.get_bits(1) != 0 {
                                                bit
                                            } else {
                                                -bit
                                            }
                                        } else if r != 15 {
                                            eobrun = (1u32 << r) + br.get_bits(r as u32);
                                            break;
                                        } else {
                                            0
                                        };
                                        while k <= se {
                                            let zz = JPG_ZIGZAG[k];
                                            if blk[zz] != 0 {
                                                if br.get_bits(1) != 0 && (blk[zz] & bit) == 0 {
                                                    if blk[zz] > 0 {
                                                        blk[zz] = blk[zz].wrapping_add(bit);
                                                    } else {
                                                        blk[zz] = blk[zz].wrapping_sub(bit);
                                                    }
                                                }
                                            } else if r == 0 {
                                                if new_val != 0 {
                                                    blk[zz] = new_val;
                                                }
                                                k += 1;
                                                break;
                                            } else {
                                                r -= 1;
                                            }
                                            k += 1;
                                        }
                                    }
                                }
                                if eobrun > 0 {
                                    while k <= se {
                                        let zz = JPG_ZIGZAG[k];
                                        if blk[zz] != 0 && br.get_bits(1) != 0 && (blk[zz] & bit) == 0 {
                                            if blk[zz] > 0 {
                                                blk[zz] = blk[zz].wrapping_add(bit);
                                            } else {
                                                blk[zz] = blk[zz].wrapping_sub(bit);
                                            }
                                        }
                                        k += 1;
                                    }
                                    eobrun -= 1;
                                }
                            }
                            if restart_interval > 0 {
                                left -= 1;
                                if left == 0 && !(bx + 1 == bw && by + 1 == bh_cnt) {
                                    br.consume_restart();
                                    eobrun = 0;
                                    left = restart_interval;
                                }
                            }
                        }
                    }
                } else {
                    // Progressive DC scan (interleaved or single component)
                    if ah == 0 {
                        for &(_cidx, td, _ta) in &scan_comps {
                            if !dc_huff[td].valid {
                                return None;
                            }
                        }
                    }
                    let (scan_mw, scan_mh) = if ns == 1 {
                        let c = &comps[scan_comps[0].0];
                        (
                            ((width as usize) * c.h).div_ceil(h_max * 8),
                            ((height as usize) * c.v).div_ceil(v_max * 8),
                        )
                    } else {
                        (mcu_w, mcu_h)
                    };
                    for my in 0..scan_mh {
                        for mx in 0..scan_mw {
                            for &(cidx, td, _ta) in &scan_comps {
                                let (ch, cv) = if ns == 1 {
                                    (1, 1)
                                } else {
                                    (comps[cidx].h, comps[cidx].v)
                                };
                                let full_bw = comps[cidx].blocks_w;
                                for bv in 0..cv {
                                    for bh in 0..ch {
                                        let bidx = (my * cv + bv) * full_bw + (mx * ch + bh);
                                        if ah == 0 {
                                            let s = br.decode_huff(&dc_huff[td])?;
                                            let diff = br.receive_extend(s as u32)?;
                                            dc_pred[cidx] = dc_pred[cidx].wrapping_add(diff);
                                            comps[cidx].coeffs[bidx][0] = (dc_pred[cidx] << al) as i16;
                                        } else {
                                            let bit = br.get_bits(1) as i16;
                                            comps[cidx].coeffs[bidx][0] |= bit << al;
                                        }
                                    }
                                }
                            }
                            if restart_interval > 0 {
                                mcu_left -= 1;
                                if mcu_left == 0 && !(mx + 1 == scan_mw && my + 1 == scan_mh) {
                                    br.consume_restart();
                                    dc_pred = [0; 4];
                                    mcu_left = restart_interval;
                                }
                            }
                        }
                    }
                }
                seen_sos = true;
                pos = br.sync_to_next_marker();
            }
            _ => {}
        }
    }

    if !seen_sof || !seen_sos {
        return None;
    }
    if progressive {
        for c in &mut comps {
            if !quant_valid[c.tq] {
                return None;
            }
            let bytes = c.stride.checked_mul(c.blocks_h * 8)?;
            c.pixels = vec![0u8; bytes];
            let mut pix = [0u8; 64];
            for by in 0..c.blocks_h {
                for bx in 0..c.blocks_w {
                    jpg_idct_block(&c.coeffs[by * c.blocks_w + bx], &quants[c.tq], &mut pix);
                    for row in 0..8 {
                        let off = (by * 8 + row) * c.stride + bx * 8;
                        c.pixels[off..off + 8].copy_from_slice(&pix[row * 8..row * 8 + 8]);
                    }
                }
            }
        }
    }

    let w = width as usize;
    let h = height as usize;
    let mut bgra = vec![0u8; w * h * 4];
    let ncomp = comps.len();
    let is_rgb = ncomp == 3
        && (adobe_transform == Some(0) || (comps[0].id == b'R' && comps[1].id == b'G' && comps[2].id == b'B'));

    for y in 0..h {
        let row_out = &mut bgra[y * w * 4..(y + 1) * w * 4];
        match ncomp {
            1 => {
                let c0 = &comps[0];
                let sy = (y * c0.v) / v_max;
                let row0 = &c0.pixels[sy * c0.stride..];
                for x in 0..w {
                    let v = row0[(x * c0.h) / h_max];
                    let o = x * 4;
                    row_out[o] = v;
                    row_out[o + 1] = v;
                    row_out[o + 2] = v;
                    row_out[o + 3] = 255;
                }
            }
            3 => {
                let c0 = &comps[0];
                let c1 = &comps[1];
                let c2 = &comps[2];
                let r0 = &c0.pixels[((y * c0.v) / v_max) * c0.stride..];
                let r1 = &c1.pixels[((y * c1.v) / v_max) * c1.stride..];
                let r2 = &c2.pixels[((y * c2.v) / v_max) * c2.stride..];
                let same_rate = c0.h == h_max && c1.h == h_max && c2.h == h_max;
                for x in 0..w {
                    let (p0, p1, p2) = if same_rate {
                        (r0[x], r1[x], r2[x])
                    } else {
                        (r0[(x * c0.h) / h_max], r1[(x * c1.h) / h_max], r2[(x * c2.h) / h_max])
                    };
                    let (r, g, b) = if is_rgb { (p0, p1, p2) } else { ycbcr_to_rgb(p0, p1, p2) };
                    let o = x * 4;
                    row_out[o] = b;
                    row_out[o + 1] = g;
                    row_out[o + 2] = r;
                    row_out[o + 3] = 255;
                }
            }
            4 => {
                let c0 = &comps[0];
                let c1 = &comps[1];
                let c2 = &comps[2];
                let c3 = &comps[3];
                let r0 = &c0.pixels[((y * c0.v) / v_max) * c0.stride..];
                let r1 = &c1.pixels[((y * c1.v) / v_max) * c1.stride..];
                let r2 = &c2.pixels[((y * c2.v) / v_max) * c2.stride..];
                let r3 = &c3.pixels[((y * c3.v) / v_max) * c3.stride..];
                let ycck = adobe_transform == Some(2);
                for x in 0..w {
                    let p0 = r0[(x * c0.h) / h_max];
                    let p1 = r1[(x * c1.h) / h_max];
                    let p2 = r2[(x * c2.h) / h_max];
                    let k = r3[(x * c3.h) / h_max] as u32;
                    let (c, m, yy) = if ycck {
                        let (rr, gg, bb) = ycbcr_to_rgb(p0, p1, p2);
                        (255 - rr, 255 - gg, 255 - bb)
                    } else {
                        (p0, p1, p2)
                    };
                    let r = ((c as u32 * k) / 255) as u8;
                    let g = ((m as u32 * k) / 255) as u8;
                    let b = ((yy as u32 * k) / 255) as u8;
                    let o = x * 4;
                    row_out[o] = b;
                    row_out[o + 1] = g;
                    row_out[o + 2] = r;
                    row_out[o + 3] = 255;
                }
            }
            _ => return None,
        }
    }

    Some(DecodedImage {
        width,
        height,
        format: IMG_FMT_JPEG,
        bgra,
    })
}

#[inline]
fn ycbcr_to_rgb(y: u8, cb: u8, cr: u8) -> (u8, u8, u8) {
    let y = (y as i32) << 16;
    let cb = cb as i32 - 128;
    let cr = cr as i32 - 128;
    let r = (y + 91881 * cr + 32768) >> 16;
    let g = (y - 22554 * cb - 46802 * cr + 32768) >> 16;
    let b = (y + 116130 * cb + 32768) >> 16;
    (r.clamp(0, 255) as u8, g.clamp(0, 255) as u8, b.clamp(0, 255) as u8)
}

// ============================================================================
// BMP Decoder
// ============================================================================

fn decode_bmp(data: &[u8]) -> Option<DecodedImage> {
    if data.len() < 54 {
        return None;
    }
    let r16 = |o: usize| u16::from_le_bytes([data[o], data[o + 1]]);
    let r32 = |o: usize| u32::from_le_bytes([data[o], data[o + 1], data[o + 2], data[o + 3]]);
    let pix_off = r32(10) as usize;
    let hdr_sz = r32(14) as usize;
    if hdr_sz < 40 || 14 + hdr_sz > data.len() || pix_off >= data.len() {
        return None;
    }
    let raw_w = r32(18) as i32;
    let raw_h = r32(22) as i32;
    if raw_w <= 0 || raw_h == 0 {
        return None;
    }
    let top_down = raw_h < 0;
    let width = raw_w as u32;
    let height = raw_h.unsigned_abs();
    let (w, h) = check_dims(width, height)?;
    let planes = r16(26);
    let bpp = r16(28);
    let comp = r32(30);
    let clr_used = r32(46) as usize;
    if planes != 1 || !matches!(comp, 0 | 3) {
        return None;
    }
    if !matches!(bpp, 1 | 4 | 8 | 16 | 24 | 32) {
        return None;
    }

    let mut pal = [[0u8; 4]; 256];
    if bpp <= 8 {
        let pal_off = 14 + hdr_sz;
        let pal_n = if clr_used != 0 {
            clr_used.min(256)
        } else {
            1usize << bpp
        };
        if pal_off + pal_n * 4 > data.len() {
            return None;
        }
        for (i, entry) in pal.iter_mut().enumerate().take(pal_n) {
            let o = pal_off + i * 4;
            *entry = [data[o], data[o + 1], data[o + 2], 255];
        }
    }

    let (rmask, gmask, bmask, amask) = if comp == 3 && 14 + hdr_sz >= 54 {
        let moff = if hdr_sz >= 56 { 54 } else { 14 + hdr_sz };
        if moff + 12 <= data.len() {
            let r = r32(moff);
            let g = r32(moff + 4);
            let b = r32(moff + 8);
            let a = if hdr_sz >= 56 && moff + 16 <= data.len() {
                r32(moff + 12)
            } else {
                0
            };
            (r, g, b, a)
        } else {
            (0x00FF_0000, 0x0000_FF00, 0x0000_00FF, 0)
        }
    } else if bpp == 16 {
        (0x7C00, 0x03E0, 0x001F, 0)
    } else {
        (0x00FF_0000, 0x0000_FF00, 0x0000_00FF, 0xFF00_0000)
    };
    let extract = |val: u32, mask: u32| -> u8 {
        if mask == 0 {
            return 0;
        }
        let tz = mask.trailing_zeros();
        let bits = (mask >> tz).count_ones();
        let v = (val & mask) >> tz;
        if bits >= 8 {
            (v >> (bits - 8)) as u8
        } else {
            ((v * 255) / ((1u32 << bits) - 1)) as u8
        }
    };

    let row_stride = (w * bpp as usize).div_ceil(32) * 4;
    if pix_off.checked_add(row_stride.checked_mul(h)?)? > data.len() {
        return None;
    }

    let mut bgra = vec![0u8; w * h * 4];
    let mut has_alpha = false;
    if bpp == 32 && comp == 0 {
        for y in 0..h {
            let srow = pix_off + y * row_stride;
            for x in 0..w {
                if data[srow + x * 4 + 3] != 0 {
                    has_alpha = true;
                    break;
                }
            }
            if has_alpha {
                break;
            }
        }
    }

    for y in 0..h {
        let sy = if top_down { y } else { h - 1 - y };
        let srow = &data[pix_off + sy * row_stride..pix_off + (sy + 1) * row_stride];
        let drow = &mut bgra[y * w * 4..(y + 1) * w * 4];
        match bpp {
            1 => {
                for x in 0..w {
                    let idx = ((srow[x >> 3] >> (7 - (x & 7))) & 1) as usize;
                    drow[x * 4..x * 4 + 4].copy_from_slice(&pal[idx]);
                }
            }
            4 => {
                for x in 0..w {
                    let b = srow[x >> 1];
                    let idx = (if (x & 1) == 0 { b >> 4 } else { b & 0xF }) as usize;
                    drow[x * 4..x * 4 + 4].copy_from_slice(&pal[idx]);
                }
            }
            8 => {
                for x in 0..w {
                    let idx = srow[x] as usize;
                    drow[x * 4..x * 4 + 4].copy_from_slice(&pal[idx]);
                }
            }
            16 => {
                for x in 0..w {
                    let v = u16::from_le_bytes([srow[x * 2], srow[x * 2 + 1]]) as u32;
                    drow[x * 4] = extract(v, bmask);
                    drow[x * 4 + 1] = extract(v, gmask);
                    drow[x * 4 + 2] = extract(v, rmask);
                    drow[x * 4 + 3] = if amask != 0 { extract(v, amask) } else { 255 };
                }
            }
            24 => {
                for x in 0..w {
                    drow[x * 4] = srow[x * 3];
                    drow[x * 4 + 1] = srow[x * 3 + 1];
                    drow[x * 4 + 2] = srow[x * 3 + 2];
                    drow[x * 4 + 3] = 255;
                }
            }
            32 => {
                for x in 0..w {
                    if comp == 3 {
                        let v = u32::from_le_bytes([srow[x * 4], srow[x * 4 + 1], srow[x * 4 + 2], srow[x * 4 + 3]]);
                        drow[x * 4] = extract(v, bmask);
                        drow[x * 4 + 1] = extract(v, gmask);
                        drow[x * 4 + 2] = extract(v, rmask);
                        drow[x * 4 + 3] = if amask != 0 { extract(v, amask) } else { 255 };
                    } else {
                        drow[x * 4] = srow[x * 4];
                        drow[x * 4 + 1] = srow[x * 4 + 1];
                        drow[x * 4 + 2] = srow[x * 4 + 2];
                        drow[x * 4 + 3] = if has_alpha { srow[x * 4 + 3] } else { 255 };
                    }
                }
            }
            _ => return None,
        }
    }

    Some(DecodedImage {
        width,
        height,
        format: IMG_FMT_BMP,
        bgra,
    })
}

// ============================================================================
// C FFI bridge (linked into engine.wasm for ss_wic.c)
// ============================================================================

#[cfg(not(test))]
mod ffi {
    use super::*;

    extern "C" {
        fn malloc(size: usize) -> *mut core::ffi::c_void;
    }

    /// Decodes a PNG, JPEG, or BMP byte buffer into a C `malloc`-allocated top-down BGRA32 buffer.
    /// Returns 1 on success (`*w_out`, `*h_out`, `*fmt_out`, `*px_out` populated; caller frees `*px_out`
    /// with `free()`), or 0 on unsupported/corrupt input.
    ///
    /// # Safety
    /// `data` must point to `len` readable bytes. Output pointers (`w_out`, `h_out`, `fmt_out`, `px_out`)
    /// must be non-null writable pointers.
    #[no_mangle]
    pub unsafe extern "C" fn ss_rt_img_decode(
        data: *const u8,
        len: u32,
        w_out: *mut u32,
        h_out: *mut u32,
        fmt_out: *mut u32,
        px_out: *mut *mut u8,
    ) -> i32 {
        if data.is_null() || len == 0 || w_out.is_null() || h_out.is_null() || fmt_out.is_null() || px_out.is_null() {
            return 0;
        }
        let slice = unsafe { core::slice::from_raw_parts(data, len as usize) };
        let Some(img) = decode_image(slice) else {
            return 0;
        };
        let nbytes = img.bgra.len();
        let ptr = unsafe { malloc(nbytes.max(1)) }.cast::<u8>();
        if ptr.is_null() {
            return 0;
        }
        unsafe {
            core::ptr::copy_nonoverlapping(img.bgra.as_ptr(), ptr, nbytes);
            *w_out = img.width;
            *h_out = img.height;
            *fmt_out = img.format;
            *px_out = ptr;
        }
        1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn crc32(data: &[u8]) -> u32 {
        let mut crc = 0xFFFF_FFFFu32;
        for &b in data {
            crc ^= b as u32;
            for _ in 0..8 {
                crc = if (crc & 1) != 0 {
                    (crc >> 1) ^ 0xEDB8_8320
                } else {
                    crc >> 1
                };
            }
        }
        !crc
    }

    fn adler32(data: &[u8]) -> u32 {
        let (mut a, mut b) = (1u32, 0u32);
        for &x in data {
            a = (a + x as u32) % 65521;
            b = (b + a) % 65521;
        }
        (b << 16) | a
    }

    fn make_png_chunk(ctype: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&(body.len() as u32).to_be_bytes());
        out.extend_from_slice(ctype);
        out.extend_from_slice(body);
        let mut crc_in = Vec::with_capacity(4 + body.len());
        crc_in.extend_from_slice(ctype);
        crc_in.extend_from_slice(body);
        out.extend_from_slice(&crc32(&crc_in).to_be_bytes());
        out
    }

    #[test]
    fn decode_synthetic_rgba_png_stored_deflate() {
        // 2x1 RGBA PNG: pixel 0 = (R=10, G=20, B=30, A=255), pixel 1 = (R=200, G=150, B=100, A=128)
        let mut png = Vec::from(&b"\x89PNG\r\n\x1a\n"[..]);
        let mut ihdr = Vec::new();
        ihdr.extend_from_slice(&2u32.to_be_bytes());
        ihdr.extend_from_slice(&1u32.to_be_bytes());
        ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
        png.extend_from_slice(&make_png_chunk(b"IHDR", &ihdr));
        let raw = [0u8, 10, 20, 30, 255, 200, 150, 100, 128];
        let mut z = vec![0x78, 0x01, 0x01]; // zlib header + stored final block
        let len = raw.len() as u16;
        z.extend_from_slice(&len.to_le_bytes());
        z.extend_from_slice(&(!len).to_le_bytes());
        z.extend_from_slice(&raw);
        z.extend_from_slice(&adler32(&raw).to_be_bytes());
        png.extend_from_slice(&make_png_chunk(b"IDAT", &z));
        png.extend_from_slice(&make_png_chunk(b"IEND", &[]));

        let img = decode_image(&png).expect("png decoded");
        assert_eq!((img.width, img.height, img.format), (2, 1, IMG_FMT_PNG));
        assert_eq!(img.bgra, vec![30, 20, 10, 255, 100, 150, 200, 128]);
    }

    #[test]
    fn decode_synthetic_bmp_24bit() {
        // 2x1 bottom-up 24-bit BMP: (B=1,G=2,R=3), (B=4,G=5,R=6), padded to 8 bytes
        let mut bmp = vec![0u8; 54 + 8];
        bmp[0] = b'B';
        bmp[1] = b'M';
        bmp[10..14].copy_from_slice(&54u32.to_le_bytes());
        bmp[14..18].copy_from_slice(&40u32.to_le_bytes());
        bmp[18..22].copy_from_slice(&2i32.to_le_bytes());
        bmp[22..26].copy_from_slice(&1i32.to_le_bytes());
        bmp[26..28].copy_from_slice(&1u16.to_le_bytes());
        bmp[28..30].copy_from_slice(&24u16.to_le_bytes());
        bmp[54..60].copy_from_slice(&[1, 2, 3, 4, 5, 6]);

        let img = decode_image(&bmp).expect("bmp decoded");
        assert_eq!((img.width, img.height, img.format), (2, 1, IMG_FMT_BMP));
        assert_eq!(img.bgra, vec![1, 2, 3, 255, 4, 5, 6, 255]);
    }

    #[test]
    fn rejects_corrupt_and_empty_inputs() {
        assert!(decode_image(&[]).is_none());
        assert!(decode_image(b"hello world").is_none());
        assert!(decode_image(b"\x89PNG\r\n\x1a\n").is_none());
        assert!(decode_image(b"\xFF\xD8\xFF\xD9").is_none());
    }

    fn dct_c(i: usize) -> f64 {
        if i == 0 {
            core::f64::consts::FRAC_1_SQRT_2
        } else {
            1.0
        }
    }

    fn dct_basis(x: usize, y: usize, u: usize, v: usize) -> f64 {
        let pi = core::f64::consts::PI;
        ((2 * x + 1) as f64 * u as f64 * pi / 16.0).cos() * ((2 * y + 1) as f64 * v as f64 * pi / 16.0).cos()
    }

    /// Exact 2D IDCT in f64 (ITU-T T.81 A.3.3), natural-order input, level-shifted output.
    fn idct_ref(coef: &[f64; 64]) -> [f64; 64] {
        let mut out = [0f64; 64];
        for y in 0..8 {
            for x in 0..8 {
                let mut s = 0f64;
                for v in 0..8 {
                    for u in 0..8 {
                        s += dct_c(u) * dct_c(v) * coef[v * 8 + u] * dct_basis(x, y, u, v);
                    }
                }
                out[y * 8 + x] = s / 4.0 + 128.0;
            }
        }
        out
    }

    /// Exact forward 2D DCT in f64 (inverse of `idct_ref` before the level shift).
    fn fdct_ref(p: &[f64; 64]) -> [f64; 64] {
        let mut out = [0f64; 64];
        for v in 0..8 {
            for u in 0..8 {
                let mut s = 0f64;
                for y in 0..8 {
                    for x in 0..8 {
                        s += p[y * 8 + x] * dct_basis(x, y, u, v);
                    }
                }
                out[v * 8 + u] = dct_c(u) * dct_c(v) * s / 4.0;
            }
        }
        out
    }

    fn assert_idct_matches_ref(coeffs: &[i16; 64], quant: &[u16; 64], what: &str) {
        let mut out = [0u8; 64];
        jpg_idct_block(coeffs, quant, &mut out);
        let mut deq = [0f64; 64];
        for i in 0..64 {
            deq[i] = coeffs[i] as f64 * quant[i] as f64;
        }
        let exp = idct_ref(&deq);
        for i in 0..64 {
            let want = exp[i].round().clamp(0.0, 255.0) as i32;
            assert!(
                (out[i] as i32 - want).abs() <= 1,
                "{what}: pixel {i} = {} want {want}",
                out[i]
            );
        }
    }

    #[test]
    fn idct_matches_f64_reference_on_all_basis_vectors() {
        let quant = [1u16; 64];
        for k in 0..64 {
            let mut coeffs = [0i16; 64];
            coeffs[k] = 400;
            assert_idct_matches_ref(&coeffs, &quant, &format!("basis {k}"));
        }
    }

    #[test]
    fn idct_matches_f64_reference_on_random_blocks() {
        let mut seed = 0x2545_F491u32;
        let mut next = move || {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed
        };
        for b in 0..1000 {
            let mut coeffs = [0i16; 64];
            let mut quant = [0u16; 64];
            for i in 0..64 {
                coeffs[i] = ((next() % 65) as i32 - 32) as i16;
                quant[i] = 1 + (next() % 8) as u16;
            }
            assert_idct_matches_ref(&coeffs, &quant, &format!("random block {b}"));
        }
    }

    /// Bit writer for the synthetic JPEG encoder (0xFF stuffing, 1-bit padding).
    struct Bits {
        out: Vec<u8>,
        acc: u32,
        n: u32,
    }

    impl Bits {
        fn new() -> Self {
            Self {
                out: Vec::new(),
                acc: 0,
                n: 0,
            }
        }

        fn put(&mut self, code: u32, len: u32) {
            for i in (0..len).rev() {
                self.acc = (self.acc << 1) | ((code >> i) & 1);
                self.n += 1;
                if self.n == 8 {
                    let b = self.acc as u8;
                    self.out.push(b);
                    if b == 0xFF {
                        self.out.push(0);
                    }
                    self.acc = 0;
                    self.n = 0;
                }
            }
        }

        fn finish(mut self) -> Vec<u8> {
            while self.n != 0 {
                self.put(1, 1);
            }
            self.out
        }
    }

    /// Test Huffman tables use 8-bit codes assigned in symbol-list order (canonical, no shorter codes).
    /// DC: categories 0..=11. AC: EOB (0x00), ZRL (0xF0), then (run 0..=15, size 1..=11).
    fn dc_syms() -> Vec<u8> {
        (0..12u8).collect()
    }

    fn ac_syms() -> Vec<u8> {
        let mut v = vec![0x00, 0xF0];
        for r in 0..16u8 {
            for s in 1..=11u8 {
                v.push((r << 4) | s);
            }
        }
        v
    }

    fn ac_index(sym: u8) -> u32 {
        match sym {
            0x00 => 0,
            0xF0 => 1,
            _ => 2 + (sym >> 4) as u32 * 11 + ((sym & 0x0F) as u32 - 1),
        }
    }

    fn amp(v: i32) -> (u32, u32) {
        if v == 0 {
            return (0, 0);
        }
        let size = 32 - v.unsigned_abs().leading_zeros();
        let bits = if v > 0 { v } else { v + (1i32 << size) - 1 };
        (size, bits as u32)
    }

    fn put_dc(bw: &mut Bits, dc: i32, pred: &mut i32) {
        let (s, b) = amp(dc - *pred);
        *pred = dc;
        bw.put(s, 8);
        bw.put(b, s);
    }

    fn put_ac(bw: &mut Bits, z: &[i32; 64]) {
        let mut run = 0u32;
        for &v in &z[1..] {
            if v == 0 {
                run += 1;
                continue;
            }
            while run >= 16 {
                bw.put(ac_index(0xF0), 8);
                run -= 16;
            }
            let (s, b) = amp(v);
            bw.put(ac_index(((run << 4) | s) as u8), 8);
            bw.put(b, s);
            run = 0;
        }
        if run > 0 {
            bw.put(ac_index(0x00), 8);
        }
    }

    fn zigzag(nat: &[i32; 64]) -> [i32; 64] {
        let mut z = [0i32; 64];
        for k in 0..64 {
            z[k] = nat[JPG_ZIGZAG[k]];
        }
        z
    }

    /// High-contrast luma test pattern: edges every 5 px (x) and 3 px (y), so odd DCT frequencies dominate.
    fn pattern(x: usize, y: usize) -> u8 {
        if (x / 5 + y / 3).is_multiple_of(2) {
            235
        } else {
            20
        }
    }

    fn seg(out: &mut Vec<u8>, marker: u8, body: &[u8]) {
        out.extend([0xFF, marker]);
        out.extend(((body.len() + 2) as u16).to_be_bytes());
        out.extend(body);
    }

    fn dht_body(tc_th: u8, syms: &[u8]) -> Vec<u8> {
        let mut b = vec![tc_th];
        let mut counts = [0u8; 16];
        counts[7] = syms.len() as u8;
        b.extend(counts);
        b.extend(syms);
        b
    }

    #[derive(Clone, Copy)]
    enum Scans {
        Interleaved,
        NonInterleaved,
        Progressive,
    }

    fn put_mcus(
        bw: &mut Bits,
        coefs: &[Vec<[i32; 64]>],
        sampling: &[(u8, usize, usize)],
        mcu: (usize, usize),
        ac: bool,
    ) {
        let mut pred = [0i32; 4];
        for my in 0..mcu.1 {
            for mx in 0..mcu.0 {
                for (c, &(_, hs, vs)) in sampling.iter().enumerate() {
                    for bv in 0..vs {
                        for bh in 0..hs {
                            let z = zigzag(&coefs[c][(my * vs + bv) * (mcu.0 * hs) + mx * hs + bh]);
                            put_dc(bw, z[0], &mut pred[c]);
                            if ac {
                                put_ac(bw, &z);
                            }
                        }
                    }
                }
            }
        }
    }

    /// Synthesizes a 3-component JPEG (Y = `pattern`, Cb/Cr = 128, quantization step 1) with
    /// the forward DCT of `fdct_ref`, so the decoder output must reproduce `pattern` closely.
    fn encode_test_jpeg(w: usize, h: usize, sampling: &[(u8, usize, usize)], scans: Scans) -> Vec<u8> {
        let hmax = sampling.iter().map(|s| s.1).max().unwrap();
        let vmax = sampling.iter().map(|s| s.2).max().unwrap();
        let mcu = (w.div_ceil(hmax * 8), h.div_ceil(vmax * 8));
        let mut coefs: Vec<Vec<[i32; 64]>> = Vec::new();
        for (c, &(_, hs, vs)) in sampling.iter().enumerate() {
            let (gw, gh) = (mcu.0 * hs, mcu.1 * vs);
            let mut blocks = Vec::with_capacity(gw * gh);
            for by in 0..gh {
                for bx in 0..gw {
                    let mut p = [0f64; 64];
                    for y in 0..8 {
                        for x in 0..8 {
                            let sample = if c == 0 {
                                pattern((bx * 8 + x).min(w - 1), (by * 8 + y).min(h - 1)) as f64
                            } else {
                                128.0
                            };
                            p[y * 8 + x] = sample - 128.0;
                        }
                    }
                    blocks.push(fdct_ref(&p).map(|f| f.round() as i32));
                }
            }
            coefs.push(blocks);
        }

        let mut out = vec![0xFF, 0xD8];
        let mut dqt = vec![0u8];
        dqt.extend([1u8; 64]);
        seg(&mut out, 0xDB, &dqt);
        let mut sof = vec![8u8];
        sof.extend((h as u16).to_be_bytes());
        sof.extend((w as u16).to_be_bytes());
        sof.push(sampling.len() as u8);
        for &(id, hs, vs) in sampling {
            sof.extend([id, ((hs << 4) | vs) as u8, 0]);
        }
        let sof_marker = match scans {
            Scans::Progressive => 0xC2,
            _ => 0xC0,
        };
        seg(&mut out, sof_marker, &sof);
        seg(&mut out, 0xC4, &dht_body(0x00, &dc_syms()));
        seg(&mut out, 0xC4, &dht_body(0x10, &ac_syms()));

        let sos = |out: &mut Vec<u8>, comps: &[usize], ss: u8, se: u8| {
            let mut body = vec![comps.len() as u8];
            for &c in comps {
                body.extend([sampling[c].0, 0x00]);
            }
            body.extend([ss, se, 0x00]);
            seg(out, 0xDA, &body);
        };
        let all: Vec<usize> = (0..sampling.len()).collect();
        let comp_grid = |c: usize| {
            (
                (w * sampling[c].1).div_ceil(hmax * 8),
                (h * sampling[c].2).div_ceil(vmax * 8),
            )
        };
        match scans {
            Scans::Interleaved => {
                sos(&mut out, &all, 0, 63);
                let mut bw = Bits::new();
                put_mcus(&mut bw, &coefs, sampling, mcu, true);
                out.extend(bw.finish());
            }
            Scans::NonInterleaved => {
                for c in 0..sampling.len() {
                    sos(&mut out, &[c], 0, 63);
                    let (cw, ch) = comp_grid(c);
                    let gw = mcu.0 * sampling[c].1;
                    let mut bw = Bits::new();
                    let mut pred = 0i32;
                    for by in 0..ch {
                        for bx in 0..cw {
                            let z = zigzag(&coefs[c][by * gw + bx]);
                            put_dc(&mut bw, z[0], &mut pred);
                            put_ac(&mut bw, &z);
                        }
                    }
                    out.extend(bw.finish());
                }
            }
            Scans::Progressive => {
                sos(&mut out, &all, 0, 0);
                let mut bw = Bits::new();
                put_mcus(&mut bw, &coefs, sampling, mcu, false);
                out.extend(bw.finish());
                for c in 0..sampling.len() {
                    sos(&mut out, &[c], 1, 63);
                    let (cw, ch) = comp_grid(c);
                    let gw = mcu.0 * sampling[c].1;
                    let mut bw = Bits::new();
                    for by in 0..ch {
                        for bx in 0..cw {
                            put_ac(&mut bw, &zigzag(&coefs[c][by * gw + bx]));
                        }
                    }
                    out.extend(bw.finish());
                }
            }
        }
        out.extend([0xFF, 0xD9]);
        out
    }

    fn assert_decodes_pattern(jpeg: &[u8], w: usize, h: usize) {
        let img = decode_image(jpeg).expect("synthetic JPEG decodes");
        assert_eq!(
            (img.width as usize, img.height as usize, img.format),
            (w, h, IMG_FMT_JPEG)
        );
        let mut worst = 0i32;
        for y in 0..h {
            for x in 0..w {
                let px = &img.bgra[(y * w + x) * 4..(y * w + x) * 4 + 4];
                assert_eq!(px[3], 255);
                assert!(
                    px[0] == px[1] && px[1] == px[2],
                    "chroma must stay neutral at ({x}, {y})"
                );
                worst = worst.max((px[2] as i32 - pattern(x, y) as i32).abs());
            }
        }
        assert!(worst <= 2, "worst pixel error {worst} exceeds the quantization bound");
    }

    #[test]
    fn decodes_baseline_444_high_contrast_edges() {
        let j = encode_test_jpeg(40, 24, &[(1, 1, 1), (2, 1, 1), (3, 1, 1)], Scans::Interleaved);
        assert_decodes_pattern(&j, 40, 24);
    }

    #[test]
    fn decodes_baseline_420_interleaved_with_mcu_padding() {
        let j = encode_test_jpeg(40, 24, &[(1, 2, 2), (2, 1, 1), (3, 1, 1)], Scans::Interleaved);
        assert_decodes_pattern(&j, 40, 24);
    }

    #[test]
    fn decodes_baseline_420_non_interleaved_single_component_scans() {
        let j = encode_test_jpeg(40, 24, &[(1, 2, 2), (2, 1, 1), (3, 1, 1)], Scans::NonInterleaved);
        assert_decodes_pattern(&j, 40, 24);
    }

    #[test]
    fn decodes_progressive_420_spectral_scans() {
        let j = encode_test_jpeg(40, 24, &[(1, 2, 2), (2, 1, 1), (3, 1, 1)], Scans::Progressive);
        assert_decodes_pattern(&j, 40, 24);
    }

    #[test]
    fn rejects_malformed_huffman_and_bit_lengths_without_panic() {
        // Over-subscribed DC table: three 1-bit codes.
        let mut dqt = vec![0u8];
        dqt.extend([1u8; 64]);
        let mut over = vec![0xFF, 0xD8];
        seg(&mut over, 0xDB, &dqt);
        seg(&mut over, 0xC0, &[8, 0, 8, 0, 8, 1, 1, 0x11, 0]);
        let mut dht = vec![0x00, 3];
        dht.extend([0u8; 15]);
        dht.extend([0u8, 1, 2]);
        seg(&mut over, 0xC4, &dht);
        seg(&mut over, 0xC4, &dht_body(0x10, &[0x00]));
        seg(&mut over, 0xDA, &[1, 1, 0x00, 0, 63, 0]);
        over.extend([0x00; 16]);
        over.extend([0xFF, 0xD9]);
        assert!(decode_image(&over).is_none());

        // DC symbol 0xFF (category > 15) on a 1-bit code: receive_extend must reject it.
        let mut bad_size = vec![0xFF, 0xD8];
        seg(&mut bad_size, 0xDB, &dqt);
        seg(&mut bad_size, 0xC0, &[8, 0, 8, 0, 8, 1, 1, 0x11, 0]);
        let mut dc = vec![0x00, 1];
        dc.extend([0u8; 15]);
        dc.push(0xFF);
        seg(&mut bad_size, 0xC4, &dc);
        seg(&mut bad_size, 0xC4, &dht_body(0x10, &[0x00]));
        seg(&mut bad_size, 0xDA, &[1, 1, 0x00, 0, 63, 0]);
        bad_size.extend([0x00; 16]);
        bad_size.extend([0xFF, 0xD9]);
        assert!(decode_image(&bad_size).is_none());

        // Truncated scans must not panic.
        let full = encode_test_jpeg(40, 24, &[(1, 2, 2), (2, 1, 1), (3, 1, 1)], Scans::Interleaved);
        for cut in [full.len() / 3, full.len() / 2, full.len() - 3] {
            let _ = decode_image(&full[..cut]);
        }
    }
}
