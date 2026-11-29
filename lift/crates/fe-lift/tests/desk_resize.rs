//! Issue #1541: the screen changes size (DPR change) and the picture of the desktop compositor (runtime/fle_desk.c) must follow it in every path that draws it.
//! fle_desk_scene() takes the new size for its description without a new picture; a compose that follows (after a resync) draws the whole screen with that size,
//! so it must make the picture of the new size. Built with AddressSanitizer: a write past the picture is the failure (the heap of the wasm build has the same hazard).
//! The window table and the surfaces are the STUBS of desk1_compose.rs (only what the compositor reads).

mod etxt_common;

use std::path::PathBuf;
use std::process::Command;

fn manifest() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}
fn rt_dir() -> PathBuf {
    manifest().join("../../runtime")
}
fn work_dir() -> PathBuf {
    let d = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("desk_resize");
    std::fs::create_dir_all(&d).unwrap();
    d
}

const PROG: &str = r##"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "fle_desk.h"
#include "fle_input.h"
#include "fle_layered.h"
#include "fle_raster.h"
#include "fle_screen.h"
#include "fle_win.h"
#include "fle_class.h"

#define STUB_N 16
typedef struct { uint32_t lid; int visible; int32_t x, y; uint32_t w, h; fle_rsurf s; fle_layered_info li; int layered; } win_t;
static win_t W[STUB_N];
static unsigned order[STUB_N];
static unsigned norder;

unsigned fle_win_input_toplevels(uint64_t *h, unsigned max) { unsigned n = 0; for (; n < norder && n < max; n++) h[n] = 0x1000 + order[n]; return n; }
int fle_win_input_view(uint64_t hwnd, fle_win_iview *v) {
    win_t *w = &W[hwnd - 0x1000];
    memset(v, 0, sizeof *v); v->live = 1; v->visible = w->visible; v->ox = w->x; v->oy = w->y; v->cx = (int32_t)w->w; v->cy = (int32_t)w->h; v->lid = w->lid; return 1;
}
const fle_rsurf *fle_raster_surface_peek(uint32_t lid) { return W[lid].w ? &W[lid].s : NULL; }
int fle_win_get(uint64_t hwnd, fle_win_view *v) { (void)hwnd; memset(v, 0, sizeof *v); v->live = 1; return 1; }
int fle_class_name_of(uint16_t atom, uint16_t *out, uint16_t *len) { (void)atom; (void)out; *len = 0; return 0; }
int fle_layered_query(uint64_t hwnd, fle_layered_info *out) { win_t *w = &W[hwnd - 0x1000]; if (!w->layered) return 0; *out = w->li; return 1; }
void fle_stop(const char *api, const char *why) { fprintf(stderr, "fle: %s: %s\n", api, why); abort(); }

static int checks, failed;
#define CHECK(c, ...) do { checks++; if (!(c)) { failed++; printf("FAIL line %d: ", __LINE__); printf(__VA_ARGS__); printf("\n"); } } while (0)

static void mkwin(unsigned lid, int32_t x, int32_t y, uint32_t w, uint32_t h, uint8_t b) {
    win_t *p = &W[lid]; memset(p, 0, sizeof *p);
    p->lid = lid; p->visible = 1; p->x = x; p->y = y; p->w = w; p->h = h;
    p->s.bits = calloc(1, (size_t)w * h * 4); p->s.width = w; p->s.height = h; p->s.stride = w * 4; p->s.bpp = 32;
    for (uint32_t i = 0; i < w * h; i++) { p->s.bits[4 * i] = b; p->s.bits[4 * i + 1] = b; p->s.bits[4 * i + 2] = b; p->s.bits[4 * i + 3] = 0; }
}

int main(void) {
    const fle_desk_state *st;
    const fle_scene *sc;

    CHECK(fle_screen_set(800, 600) == 1, "the first size");
    mkwin(1, 10, 20, 300, 200, 0x11);
    order[0] = 1; norder = 1;
    st = fle_desk_compose();
    CHECK(st && st->width == 800 && st->height == 600, "the picture is the first size");
    /* the screen grows (the DPR goes up): the scene takes the new size, and a whole compose that follows must make a picture of that size */
    CHECK(fle_screen_set(1000, 700) == 1, "the grown size");
    fle_desk_scene_mode(1);
    sc = fle_desk_scene();
    CHECK(sc && sc->width == 1000 && sc->height == 700, "the scene has the grown size");
    fle_desk_resync();
    st = fle_desk_compose();
    CHECK(st && st->width == 1000 && st->height == 700 && st->stride == 4000, "the picture follows the grown size");
    CHECK(st && st->n_rects == 1 && st->rects[0].x0 == 0 && st->rects[0].y0 == 0 && st->rects[0].x1 == 1000 && st->rects[0].y1 == 700, "the whole grown picture is reported");
    printf("desk_resize: %d checks, %d failed\n", checks, failed);
    return failed != 0;
}
"##;

#[test]
fn a_picture_follows_a_screen_that_grew_under_the_scene_without_writing_past_it() {
    let dir = work_dir();
    let tag = etxt_common::uniq("desk_resize");
    let src = dir.join(format!("{tag}.c"));
    let exe = dir.join(format!("{tag}.out"));
    std::fs::write(&src, PROG).unwrap();
    let cc = Command::new("clang")
        .args(["-O0", "-g", "-fsanitize=address", "-fno-omit-frame-pointer", "-std=gnu11", "-w", "-I"])
        .arg(rt_dir())
        .arg(&src)
        .arg(rt_dir().join("fle_desk.c"))
        .arg("-o")
        .arg(&exe)
        .env("TMPDIR", &dir)
        .output()
        .expect("clang not found");
    assert!(cc.status.success(), "clang failed: {}", String::from_utf8_lossy(&cc.stderr));
    let run = Command::new(&exe).env("ASAN_OPTIONS", "detect_leaks=0").output().expect("run");
    let out = String::from_utf8_lossy(&run.stdout).to_string();
    let err = String::from_utf8_lossy(&run.stderr).to_string();
    let _ = std::fs::remove_file(&src);
    let _ = std::fs::remove_file(&exe);
    assert!(run.status.success() && !err.contains("AddressSanitizer"), "the picture wrote past its end or a check failed:\n{out}\n{err}");
    assert!(out.contains("checks, 0 failed"), "{out}");
}
