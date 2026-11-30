//! Safe Rust wrappers around the C runtime ABI bridge (`lift/runtime/fle_rust_bridge.c`).
//!
//! All guest memory reads/writes go through `fle_rt_addr` (preserving the 64 KiB Windows NULL-page
//! guard and 4 GiB upper guard on `wasm32`), all register accesses read/write the current thread's
//! TLS `R[0..15]` block, and cross-thread shared state is serialized by a real `pthread_mutex_t`.

#[cfg(not(test))]
use alloc::vec;
use alloc::vec::Vec;
#[cfg(not(test))]
use core::fmt::Write as _;

pub const FLE_CB_RETURN_ADDRESS: u64 = 0xCB00_0000;
pub const FLE_EXE_HANDLE: u64 = 0x40_0000;

pub const FLE_W32_ERR_SUCCESS: u32 = 0;
pub const FLE_W32_ERR_FILE_NOT_FOUND: u32 = 2;
pub const FLE_W32_ERR_ACCESS_DENIED: u32 = 5;
pub const FLE_W32_ERR_INVALID_HANDLE: u32 = 6;
pub const FLE_W32_ERR_INVALID_PARAMETER: u32 = 87;
pub const FLE_W32_ERR_BAD_PATHNAME: u32 = 161;
pub const FLE_W32_ERR_MORE_DATA: u32 = 234;
pub const FLE_W32_ERR_NO_MORE_ITEMS: u32 = 259;
pub const FLE_W32_ERR_NOACCESS: u32 = 998;

#[cfg(not(test))]
extern "C" {
    pub fn malloc(size: usize) -> *mut core::ffi::c_void;
    pub fn fle_rt_regs_ptr() -> *mut u64;
    pub fn fle_rt_addr(a: u64, n: u32, store: i32) -> usize;
    pub fn fle_rt_win_api_trace_on() -> i32;
    pub fn fle_rt_has_reg_page_put() -> i32;
    pub fn fle_rt_reg_page_put(buf: *const u8, len: u32);
    pub fn fle_rt_has_reg_page_saved() -> i32;
    pub fn fle_rt_reg_page_saved(buf: *mut u8, cap: u32) -> u32;
    pub fn fle_rt_reg_lock();
    pub fn fle_rt_reg_unlock();
    pub fn fle_rt_res_lock();
    pub fn fle_rt_res_unlock();
    pub fn fle_rt_stderr_write(buf: *const u8, len: u32);
    pub fn fle_rt_abort() -> !;
    pub fn fle_stop(api: *const u8, why: *const u8) -> !;
    pub fn fle_warn(api: *const u8, value: u64);
    pub fn fle_set_last_error(code: u32);
    pub fn fle_rt_vfs_restore_put(w: *const u16, n: usize, data: *mut u8, size: u64);
    pub fn fle_rt_vfs_restore_mkdir(w: *const u16, n: usize);
    pub fn fle_rt_vfs_restore_drop(w: *const u16, n: usize);
    pub fn fle_rt_module_count() -> u64;
    pub fn fle_rt_module_handle(index: u64) -> u64;
    pub fn fle_rt_module_name(index: u64) -> *const u8;
    pub fn fle_rt_realmod_present() -> i32;
    pub fn fle_rt_realmod_find_handle(h: u64) -> i32;
    pub fn fle_rt_realmod_base_of(idx: i32) -> u64;
    pub fn fle_rt_realmod_image_mapped(idx: i32) -> i32;
    pub fn fle_rt_realmod_total() -> u32;
    pub fn fle_rt_realmod_base(idx: i32) -> u64;
}

/// ASCII-only UTF-16 case folding matching `fle_w_fold` in `lift/runtime/fle_env.c`.
/// Non-ASCII code units (including UTF-16 surrogate pairs) are preserved verbatim.
#[inline]
pub const fn w_fold(c: u16) -> u16 {
    if c >= b'A' as u16 && c <= b'Z' as u16 {
        c + 32
    } else {
        c
    }
}

/// Case-insensitive UTF-16 code-unit slice comparison (ASCII case folding, matching `fle_w_icmp`).
#[inline]
pub fn w_icmp(a: &[u16], b: &[u16]) -> core::cmp::Ordering {
    let n = a.len().min(b.len());
    for i in 0..n {
        let ca = w_fold(a[i]);
        let cb = w_fold(b[i]);
        if ca != cb {
            return ca.cmp(&cb);
        }
    }
    a.len().cmp(&b.len())
}

#[inline]
pub fn w_eq_ignore_ascii_case(a: &[u16], b: &[u16]) -> bool {
    a.len() == b.len() && a.iter().zip(b.iter()).all(|(&x, &y)| w_fold(x) == w_fold(y))
}

/// CP1252 `0x80..=0x9F` widening table matching `RegOpenKeyExA`.
pub const CP1252_HI: [u16; 32] = [
    0x20AC, 0x0081, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008D,
    0x017D, 0x008F, 0x0090, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A,
    0x0153, 0x009D, 0x017E, 0x0178,
];

#[inline]
pub fn widen_cp1252(c: u8) -> u16 {
    if (0x80..0xA0).contains(&c) {
        CP1252_HI[(c - 0x80) as usize]
    } else {
        c as u16
    }
}

/// Lightweight `fmt::Write` buffer backed by `Vec<u8>` (zero `std::io` dependency).
pub struct ByteFmt(pub Vec<u8>);

impl ByteFmt {
    pub fn with_capacity(cap: usize) -> Self {
        Self(Vec::with_capacity(cap))
    }

    pub fn push_str(&mut self, s: &str) {
        self.0.extend_from_slice(s.as_bytes());
    }

    pub fn push_byte(&mut self, b: u8) {
        self.0.push(b);
    }

    pub fn push_trace_units(&mut self, s: &[u16], max: usize) {
        for &u in s.iter().take(max) {
            if (0x20..0x7f).contains(&u) && u != b'"' as u16 {
                self.0.push(u as u8);
            } else {
                self.0.push(b'?');
            }
        }
    }
}

impl core::fmt::Write for ByteFmt {
    fn write_str(&mut self, s: &str) -> core::fmt::Result {
        self.0.extend_from_slice(s.as_bytes());
        Ok(())
    }
}

#[cfg(not(test))]
pub struct LockGuard(fn());

#[cfg(not(test))]
impl Drop for LockGuard {
    fn drop(&mut self) {
        (self.0)();
    }
}

#[cfg(not(test))]
pub fn lock_reg() -> LockGuard {
    unsafe { fle_rt_reg_lock() };
    LockGuard(|| unsafe { fle_rt_reg_unlock() })
}

#[cfg(not(test))]
pub fn lock_res() -> LockGuard {
    unsafe { fle_rt_res_lock() };
    LockGuard(|| unsafe { fle_rt_res_unlock() })
}

#[cfg(not(test))]
#[inline]
pub fn reg_get(idx: usize) -> u64 {
    debug_assert!(idx < 16);
    unsafe { *fle_rt_regs_ptr().add(idx) }
}

#[cfg(not(test))]
#[inline]
pub fn reg_set(idx: usize, val: u64) {
    debug_assert!(idx < 16);
    unsafe { *fle_rt_regs_ptr().add(idx) = val }
}

#[cfg(not(test))]
#[inline]
pub fn ld_u8(addr: u64) -> u8 {
    unsafe {
        let p = fle_rt_addr(addr, 1, 0) as *const u8;
        core::ptr::read_unaligned(p)
    }
}

#[cfg(not(test))]
#[inline]
pub fn ld_u16(addr: u64) -> u16 {
    unsafe {
        let p = fle_rt_addr(addr, 2, 0) as *const [u8; 2];
        u16::from_le_bytes(core::ptr::read_unaligned(p))
    }
}

#[cfg(not(test))]
#[inline]
pub fn ld_u32(addr: u64) -> u32 {
    unsafe {
        let p = fle_rt_addr(addr, 4, 0) as *const [u8; 4];
        u32::from_le_bytes(core::ptr::read_unaligned(p))
    }
}

#[cfg(not(test))]
#[inline]
pub fn ld_u64(addr: u64) -> u64 {
    unsafe {
        let p = fle_rt_addr(addr, 8, 0) as *const [u8; 8];
        u64::from_le_bytes(core::ptr::read_unaligned(p))
    }
}

#[cfg(not(test))]
#[inline]
pub fn st_u16(addr: u64, val: u16) {
    unsafe {
        let p = fle_rt_addr(addr, 2, 1) as *mut [u8; 2];
        core::ptr::write_unaligned(p, val.to_le_bytes());
    }
}

#[cfg(not(test))]
#[inline]
pub fn st_u32(addr: u64, val: u32) {
    unsafe {
        let p = fle_rt_addr(addr, 4, 1) as *mut [u8; 4];
        core::ptr::write_unaligned(p, val.to_le_bytes());
    }
}

#[cfg(not(test))]
#[inline]
pub fn st_u64(addr: u64, val: u64) {
    unsafe {
        let p = fle_rt_addr(addr, 8, 1) as *mut [u8; 8];
        core::ptr::write_unaligned(p, val.to_le_bytes());
    }
}

#[cfg(not(test))]
pub fn read_guest_bytes(addr: u64, len: usize) -> Vec<u8> {
    if len == 0 {
        return Vec::new();
    }
    let mut out = vec![0u8; len];
    unsafe {
        let p = fle_rt_addr(addr, len as u32, 0) as *const u8;
        core::ptr::copy_nonoverlapping(p, out.as_mut_ptr(), len);
    }
    out
}

#[cfg(not(test))]
pub fn write_guest_bytes(addr: u64, data: &[u8]) {
    if data.is_empty() {
        return;
    }
    unsafe {
        let p = fle_rt_addr(addr, data.len() as u32, 1) as *mut u8;
        core::ptr::copy_nonoverlapping(data.as_ptr(), p, data.len());
    }
}

#[cfg(not(test))]
pub fn write_guest_wstr_nul(addr: u64, units: &[u16]) {
    let bytes = (units.len() + 1) * 2;
    unsafe {
        let p = fle_rt_addr(addr, bytes as u32, 1) as *mut u8;
        for (i, &u) in units.iter().enumerate() {
            let b = u.to_le_bytes();
            *p.add(i * 2) = b[0];
            *p.add(i * 2 + 1) = b[1];
        }
        *p.add(units.len() * 2) = 0;
        *p.add(units.len() * 2 + 1) = 0;
    }
}

/// Argument `n` (1-based) of the Microsoft x64 calling convention (`fle_arg`).
#[cfg(not(test))]
#[inline]
pub fn arg(n: u32) -> u64 {
    match n {
        1 => reg_get(1),
        2 => reg_get(2),
        3 => reg_get(8),
        4 => reg_get(9),
        _ => ld_u64(reg_get(4).wrapping_add(0x28 + 8 * (n as u64 - 5))),
    }
}

#[cfg(not(test))]
pub fn stop_cstr(api: &core::ffi::CStr, why: &core::ffi::CStr) -> ! {
    unsafe { fle_stop(api.as_ptr() as *const u8, why.as_ptr() as *const u8) }
}

#[cfg(not(test))]
pub fn stop_str(api: &str, why: &str) -> ! {
    let mut a = Vec::with_capacity(api.len() + 1);
    a.extend_from_slice(api.as_bytes());
    a.push(0);
    let mut w = Vec::with_capacity(why.len() + 1);
    w.extend_from_slice(why.as_bytes());
    w.push(0);
    unsafe { fle_stop(a.as_ptr(), w.as_ptr()) }
}

#[cfg(not(test))]
pub fn warn_cstr(api: &core::ffi::CStr, code: u64) {
    unsafe { fle_warn(api.as_ptr() as *const u8, code) }
}

#[cfg(not(test))]
pub fn set_last_error(code: u32) {
    unsafe { fle_set_last_error(code) }
}

#[cfg(not(test))]
pub fn stderr_write(bytes: &[u8]) {
    if !bytes.is_empty() {
        unsafe { fle_rt_stderr_write(bytes.as_ptr(), bytes.len() as u32) };
    }
}

/// Reads a NUL-terminated UTF-16LE guest string up to `maxlen` units (matching `fle_w_read_alloc`).
#[cfg(not(test))]
pub fn read_guest_wstr(api: &str, guest: u64, maxlen: usize) -> Vec<u16> {
    if guest == 0 {
        stop_str(api, "NULL string pointer");
    }
    let mut out = Vec::new();
    let mut off = 0u64;
    loop {
        let u = ld_u16(guest.wrapping_add(off));
        if u == 0 {
            return out;
        }
        if out.len() >= maxlen {
            stop_str(api, "wide string longer than the supported limit");
        }
        out.push(u);
        off += 2;
    }
}

/// Reads a NUL-terminated CP1252 ANSI guest string up to `maxlen` bytes and widens it to UTF-16.
#[cfg(not(test))]
pub fn read_guest_astr_cp1252(api: &str, guest: u64, maxlen: usize) -> Vec<u16> {
    let mut out = Vec::new();
    let mut off = 0u64;
    loop {
        let c = ld_u8(guest.wrapping_add(off));
        if c == 0 {
            return out;
        }
        if out.len() >= maxlen {
            stop_str(api, "subkey name longer than the supported limit");
        }
        out.push(widen_cp1252(c));
        off += 1;
    }
}

#[cfg(not(test))]
pub fn malloc_copy(data: &[u8]) -> *mut u8 {
    if data.is_empty() {
        return core::ptr::null_mut();
    }
    unsafe {
        let p = malloc(data.len()).cast::<u8>();
        if p.is_null() {
            stop_str("runtime", "out of memory");
        }
        core::ptr::copy_nonoverlapping(data.as_ptr(), p, data.len());
        p
    }
}

#[cfg(not(test))]
pub fn trace_on() -> bool {
    unsafe { fle_rt_win_api_trace_on() != 0 }
}

/// Helper for formatting `fmt::Arguments` straight to `stderr` (used for warnings/traces).
#[cfg(not(test))]
pub fn stderr_fmt(args: core::fmt::Arguments<'_>) {
    let mut b = ByteFmt::with_capacity(128);
    let _ = b.write_fmt(args);
    stderr_write(&b.0);
}
