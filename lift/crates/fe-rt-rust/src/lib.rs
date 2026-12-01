//! Memory-safe Rust runtime subsystems linked into `engine.wasm` via bare `wasm-ld`
//! (Project Crucible Milestone 5).
//!
//! Replaces:
//! - `lift/runtime/fle_reg.c` (Win32 registry hive + OPFS HKCU/user-file journal persistence)
//! - `lift/runtime/fle_res.c` (PE32+ `.rsrc` tree, RT_STRING, RT_GROUP_ICON, RT_GROUP_CURSOR DIB decoder, Delphi DFM patcher, RT_VERSION)
//! - Path normalization, Windows reserved device validation, and wildcard matching in `lift/runtime/fle_vfs.c`
//!
//! Compiled as `#![no_std]` + `alloc` (forwarding allocations to C's thread-safe `dlmalloc-mt`)
//! with `panic = "abort"` for zero `std` bloat in `engine.wasm`, while supporting full `std`
//! host unit tests via `cargo test -p fe-rt-rust`.

#![cfg_attr(all(not(test), panic = "abort"), no_std)]

extern crate alloc;

pub mod abi;
pub mod img;
pub mod path;
pub mod reg;
pub mod res;

#[cfg(all(not(test), panic = "abort"))]
mod no_std_rt {
    use core::alloc::{GlobalAlloc, Layout};
    use core::panic::PanicInfo;

    extern "C" {
        fn malloc(size: usize) -> *mut core::ffi::c_void;
        fn realloc(ptr: *mut core::ffi::c_void, size: usize) -> *mut core::ffi::c_void;
        fn free(ptr: *mut core::ffi::c_void);
        #[cfg(not(target_arch = "wasm32"))]
        fn abort() -> !;
    }

    struct CAlloc;

    unsafe impl GlobalAlloc for CAlloc {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            let sz = layout.size().max(1);
            // dlmalloc (wasm32) and glibc malloc (x86_64) guarantee >= 8/16-byte alignment;
            // all Rust allocations in this crate use <= 8-byte alignment.
            malloc(sz).cast::<u8>()
        }

        unsafe fn dealloc(&self, ptr: *mut u8, _layout: Layout) {
            free(ptr.cast::<core::ffi::c_void>());
        }

        unsafe fn realloc(&self, ptr: *mut u8, _layout: Layout, new_size: usize) -> *mut u8 {
            realloc(ptr.cast::<core::ffi::c_void>(), new_size.max(1)).cast::<u8>()
        }
    }

    #[global_allocator]
    static GLOBAL_ALLOC: CAlloc = CAlloc;

    #[cfg(not(target_arch = "wasm32"))]
    #[no_mangle]
    pub extern "C" fn rust_eh_personality() {}

    #[panic_handler]
    fn panic_handler(_info: &PanicInfo) -> ! {
        #[cfg(target_arch = "wasm32")]
        {
            core::arch::wasm32::unreachable()
        }
        #[cfg(not(target_arch = "wasm32"))]
        unsafe {
            abort()
        }
    }
}
