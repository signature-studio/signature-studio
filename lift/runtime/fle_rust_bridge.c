/* Thin C ABI bridge between lift/runtime/ and lift/crates/fe-rt-rust (Project Crucible M5).
 * Provides TLS register access (&R[0]), fle_addr bounds-checked memory translation,
 * real pthread_mutex_t locks for thread-safe registry & resource state, stderr output,
 * and weak-symbol shims so libfe_rt_rust.a links cleanly into both engine.wasm and standalone tests. */
#include <pthread.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "fle_runtime.h"
#include "fle_modules.h"
#include "fle_realmod.h"

int fle_win_api_trace_on(void) __attribute__((weak));
void fle_reg_page_put(const uint8_t *buf, uint32_t len) __attribute__((weak));
uint32_t fle_reg_page_saved(uint8_t *buf, uint32_t cap) __attribute__((weak));
void fle_vfs_restore_put(const uint16_t *w, size_t n, uint8_t *data, uint64_t size) __attribute__((weak));
void fle_vfs_restore_mkdir(const uint16_t *w, size_t n) __attribute__((weak));
void fle_vfs_restore_drop(const uint16_t *w, size_t n) __attribute__((weak));
uint64_t fle_module_count(void) __attribute__((weak));
uint64_t fle_module_handle(uint64_t index) __attribute__((weak));
const char *fle_module_name(uint64_t index) __attribute__((weak));

static pthread_mutex_t fle_rt_reg_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t fle_rt_res_mu = PTHREAD_MUTEX_INITIALIZER;

uint64_t *fle_rt_regs_ptr(void) { return &R[0]; }

uintptr_t fle_rt_addr(uint64_t a, uint32_t n, int32_t store) { return fle_addr(a, (unsigned)n, store); }

int32_t fle_rt_win_api_trace_on(void) { return fle_win_api_trace_on ? fle_win_api_trace_on() : 0; }

int32_t fle_rt_has_reg_page_put(void) { return fle_reg_page_put != NULL ? 1 : 0; }

void fle_rt_reg_page_put(const uint8_t *buf, uint32_t len) {
    if (fle_reg_page_put) fle_reg_page_put(buf, len);
}

int32_t fle_rt_has_reg_page_saved(void) { return fle_reg_page_saved != NULL ? 1 : 0; }

uint32_t fle_rt_reg_page_saved(uint8_t *buf, uint32_t cap) {
    return fle_reg_page_saved ? fle_reg_page_saved(buf, cap) : 0;
}

void fle_rt_reg_lock(void) { pthread_mutex_lock(&fle_rt_reg_mu); }
void fle_rt_reg_unlock(void) { pthread_mutex_unlock(&fle_rt_reg_mu); }
void fle_rt_res_lock(void) { pthread_mutex_lock(&fle_rt_res_mu); }
void fle_rt_res_unlock(void) { pthread_mutex_unlock(&fle_rt_res_mu); }

void fle_rt_stderr_write(const uint8_t *buf, uint32_t len) {
    if (buf && len) (void)fwrite(buf, 1, (size_t)len, stderr);
}

void fle_rt_abort(void) { abort(); }

void fle_rt_vfs_restore_put(const uint16_t *w, size_t n, uint8_t *data, uint64_t size) {
    if (fle_vfs_restore_put) fle_vfs_restore_put(w, n, data, size);
    else free(data);
}

void fle_rt_vfs_restore_mkdir(const uint16_t *w, size_t n) {
    if (fle_vfs_restore_mkdir) fle_vfs_restore_mkdir(w, n);
}

void fle_rt_vfs_restore_drop(const uint16_t *w, size_t n) {
    if (fle_vfs_restore_drop) fle_vfs_restore_drop(w, n);
}

uint64_t fle_rt_module_count(void) { return fle_module_count ? fle_module_count() : 0; }
uint64_t fle_rt_module_handle(uint64_t index) { return fle_module_handle ? fle_module_handle(index) : 0; }
const char *fle_rt_module_name(uint64_t index) { return fle_module_name ? fle_module_name(index) : ""; }

int32_t fle_rt_realmod_present(void) { return FLE_REALMOD_PRESENT() ? 1 : 0; }
int32_t fle_rt_realmod_find_handle(uint64_t h) { return FLE_REALMOD_PRESENT() ? fle_realmod_find_handle(h) : -1; }
uint64_t fle_rt_realmod_base_of(int32_t idx) { return FLE_REALMOD_PRESENT() ? fle_realmod_base_of(idx) : 0; }
int32_t fle_rt_realmod_image_mapped(int32_t idx) { return FLE_REALMOD_PRESENT() ? fle_realmod_image_mapped(idx) : 0; }
uint32_t fle_rt_realmod_total(void) { return FLE_REALMOD_PRESENT() ? (uint32_t)fle_realmod_total() : 0; }
uint64_t fle_rt_realmod_base(int32_t idx) { return FLE_REALMOD_PRESENT() ? fle_realmod_base(idx) : 0; }
