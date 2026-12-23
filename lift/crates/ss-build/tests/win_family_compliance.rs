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

/// Compiles `harness` with the runtime sources `sources` (file names in lift/runtime), runs it natively and asserts that it exits 0.
/// Each harness stops with a message on the first failed CHECK, and ss_stop exits 2, so a stop of the runtime fails the test.
fn run_harness(name: &str, harness: &str, sources: &[&str]) {
    run_harness_with_ld(name, harness, sources, &[], &[]);
}

/// As run_harness, with `cc_flags` given to the compiler after the common flags and `ld_flags` to the linker after the sources.
fn run_harness_with_ld(name: &str, harness: &str, sources: &[&str], cc_flags: &[&str], ld_flags: &[&str]) {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let tmp = PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
    let c_path = tmp.join(format!("win_family_{name}_{}.c", std::process::id()));
    let bin_path = tmp.join(format!("win_family_{name}_{}.bin", std::process::id()));
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);
    fs::write(&c_path, harness).expect("write the win family harness");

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
        .args(cc_flags)
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .args(sources.iter().map(|s| runtime_dir.join(s)))
        .args(ld_flags)
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the win family harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    let run = Command::new(&bin_path).output().expect("run the win family harness");
    assert!(
        run.status.success(),
        "win family harness {name} failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        run.status,
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

const CURSOR_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_modules.h"
#include "ss_cursor.h"
#include "ss_loadimage.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define ERROR_RESOURCE_TYPE_NOT_FOUND 1813u

uint64_t R[16];
static uint32_t last_error;
static uint64_t frame[8];

void ss_set_last_error(uint32_t code) { last_error = code; }
void ss_stop(const char *api, const char *why) { fprintf(stderr, "ss_stop %s: %s\n", api, why); exit(2); }
int ss_res_cursor_group_ok(const char *api, uint32_t id) { (void)api; (void)id; return 0; }
int ss_res_cursor_group_ok_at(const char *api, uint64_t base, uint32_t id) { (void)api; (void)base; (void)id; return 0; }
uint64_t ss_gdi_std_icon_handle(uint64_t id) { (void)id; return 0; }

static const uint32_t idcs[16] = {
    SS_CURSOR_IDC_ARROW, SS_CURSOR_IDC_IBEAM, SS_CURSOR_IDC_WAIT, SS_CURSOR_IDC_CROSS,
    SS_CURSOR_IDC_UPARROW, SS_CURSOR_IDC_SIZENWSE, SS_CURSOR_IDC_SIZENESW, SS_CURSOR_IDC_SIZEWE,
    SS_CURSOR_IDC_SIZENS, SS_CURSOR_IDC_SIZEALL, SS_CURSOR_IDC_NO, SS_CURSOR_IDC_HAND,
    SS_CURSOR_IDC_APPSTARTING, SS_CURSOR_IDC_HELP, SS_CURSOR_IDC_PIN, SS_CURSOR_IDC_PERSON,
};

static void load_cursor(uint64_t name)
{
    R[1] = 0; R[2] = name; R[8] = 0; R[9] = 0; R[4] = (uint64_t)(uintptr_t)frame;
    last_error = 0;
    ss_imp_LoadCursorW();
}

/* LoadImageW(NULL, name, IMAGE_CURSOR, 32, 32, LR_SHARED): cx in r9, cy and fuLoad at [rsp+0x28] and [rsp+0x30] */
static void load_image(uint64_t hinst, uint64_t name)
{
    R[1] = hinst; R[2] = name; R[8] = SS_IMAGE_CURSOR; R[9] = 32; R[4] = (uint64_t)(uintptr_t)frame;
    frame[5] = 32; frame[6] = SS_LR_SHARED;
    last_error = 0;
    ss_imp_LoadImageW();
}

static void load_image_a(uint64_t hinst, uint64_t name)
{
    R[1] = hinst; R[2] = name; R[8] = SS_IMAGE_CURSOR; R[9] = 32; R[4] = (uint64_t)(uintptr_t)frame;
    frame[5] = 32; frame[6] = SS_LR_SHARED;
    last_error = 0;
    ss_imp_LoadImageA();
}

int main(void)
{
    uint64_t handles[16];
    static const uint32_t undefined[] = { 0, 1, 32511, 32517, 32640, 32641, 32652, 0xFFFFu };
    unsigned i, j;

    /* the sixteen identifiers of LoadCursorW are answered, each with its own shared handle */
    for (i = 0; i < 16; i++) {
        load_cursor(idcs[i]);
        CHECK(R[0] != 0 && last_error == 0);
        CHECK(ss_cursor_idc_of(R[0]) == idcs[i]);
        CHECK(ss_cursor_is_shared_handle(R[0]) == 1);
        handles[i] = R[0];
    }
    for (i = 0; i < 16; i++)
        for (j = 0; j < i; j++) CHECK(handles[i] != handles[j]);
    for (i = 0; i < 16; i++) {
        load_cursor(idcs[i]);
        CHECK(R[0] == handles[i]);
    }

    /* LoadImageW(NULL, IDC_*) answers the same sixteen handles as LoadCursorW */
    for (i = 0; i < 16; i++) {
        load_image(0, idcs[i]);
        CHECK(R[0] == handles[i] && last_error == 0);
    }

    /* LoadImageA with an integer identifier is the same call as LoadImageW */
    for (i = 0; i < 16; i++) {
        load_image_a(0, idcs[i]);
        CHECK(R[0] == handles[i] && last_error == 0);
    }
    load_image_a(0, undefined[0]);
    CHECK(R[0] == 0 && last_error == ERROR_RESOURCE_TYPE_NOT_FOUND);

    /* an identifier that is not one of the sixteen fails with NULL and ERROR_RESOURCE_TYPE_NOT_FOUND, without a stop */
    for (i = 0; i < sizeof undefined / sizeof undefined[0]; i++) {
        load_cursor(undefined[i]);
        CHECK(R[0] == 0 && last_error == ERROR_RESOURCE_TYPE_NOT_FOUND);
        load_image(0, undefined[i]);
        CHECK(R[0] == 0 && last_error == ERROR_RESOURCE_TYPE_NOT_FOUND);
    }

    /* the DLL's IDC_HAND that the DLL does not have stays NULL (decision 0062) */
    load_image(SS_EXE_HANDLE, SS_LI_MODULE_MISSING);
    CHECK(R[0] == 0 && last_error == 0);
    return 0;
}
"#;

const SPI_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_spi.h"
#include "ss_monitor.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define ERROR_INVALID_PARAMETER 87u

uint64_t R[16];
static uint32_t last_error;

void ss_set_last_error(uint32_t code) { last_error = code; }
void ss_stop(const char *api, const char *why) { fprintf(stderr, "ss_stop %s: %s\n", api, why); exit(2); }

static uint64_t spi(uint64_t action, uint64_t ui, void *pv, uint64_t fwin)
{
    R[1] = action; R[2] = ui; R[8] = (uint64_t)(uintptr_t)pv; R[9] = fwin;
    last_error = 0;
    ss_imp_SystemParametersInfoW();
    return R[0];
}

static void expect_invalid(uint64_t action, uint64_t ui, void *pv, uint64_t fwin)
{
    CHECK(spi(action, ui, pv, fwin) == 0 && last_error == ERROR_INVALID_PARAMETER);
}

int main(void)
{
    uint32_t v = 0, anim[2] = { 8, 0 }, anim2[2] = { 8, 1 }, bad[2] = { 4, 0 };
    int32_t rc[4];
    uint8_t lf[SS_SPI_LOGFONTW_SIZE];
    uint8_t ncm[SS_SPI_NCM_SIZE];
    uint8_t buf[SS_SPI_NCM_SIZE];

    /* SPI_GETWHEELSCROLLLINES: the default 3; uiParam must be zero; fWinIni is not looked at for a get action */
    CHECK(spi(SS_SPI_GETWHEELSCROLLLINES, 0, &v, 0) == 1 && v == SS_SPI_WHEELSCROLLLINES);
    v = 0;
    CHECK(spi(SS_SPI_GETWHEELSCROLLLINES, 0, &v, 0x1234) == 1 && v == SS_SPI_WHEELSCROLLLINES);
    expect_invalid(SS_SPI_GETWHEELSCROLLLINES, 0, NULL, 0);
    expect_invalid(SS_SPI_GETWHEELSCROLLLINES, 1, &v, 0);

    /* the work area and the scalar queries */
    CHECK(spi(SS_SPI_GETWORKAREA, 0, rc, 0) == 1);
    CHECK(rc[0] == SS_MONITOR_WORK_LEFT && rc[1] == SS_MONITOR_WORK_TOP && rc[2] == SS_MONITOR_WORK_RIGHT && rc[3] == SS_MONITOR_WORK_BOTTOM);
    CHECK(spi(SS_SPI_GETFONTSMOOTHINGCONTRAST, 0, &v, 0) == 1 && v == SS_SPI_FONTSMOOTHINGCONTRAST);
    CHECK(spi(SS_SPI_GETFONTSMOOTHINGTYPE, 0, &v, 0) == 1 && v == SS_SPI_FONTSMOOTHING_STANDARD);
    CHECK(spi(SS_SPI_GETFONTSMOOTHINGORIENTATION, 0, &v, 0) == 1 && v == SS_SPI_FONTSMOOTHINGORIENTATION_RGB);
    CHECK(spi(SS_SPI_GETCURSORSHADOW, 0, &v, 0) == 1 && v == SS_SPI_CURSORSHADOW);
    expect_invalid(SS_SPI_GETCURSORSHADOW, 0, NULL, 0);

    /* SPI_GETICONTITLELOGFONT: uiParam is sizeof(LOGFONTW); the face is the provisional system font */
    CHECK(spi(SS_SPI_GETICONTITLELOGFONT, SS_SPI_LOGFONTW_SIZE, lf, 0) == 1);
    CHECK(lf[28] == 'S' && lf[29] == 0 && lf[30] == 'e');
    expect_invalid(SS_SPI_GETICONTITLELOGFONT, SS_SPI_LOGFONTW_SIZE - 1, lf, 0);
    expect_invalid(SS_SPI_GETICONTITLELOGFONT, SS_SPI_LOGFONTW_SIZE, NULL, 0);

    /* SPI_GETNONCLIENTMETRICS: cbSize 0x1f8 or 0x1f4, uiParam 0 (the guest's form) or cbSize */
    memset(ncm, 0, sizeof ncm);
    ((uint32_t *)ncm)[0] = SS_SPI_NCM_SIZE;
    CHECK(spi(SS_SPI_GETNONCLIENTMETRICS, 0, ncm, 0) == 1);
    CHECK(((uint32_t *)ncm)[1] == SS_SPI_BORDERWIDTH && ((uint32_t *)ncm)[SS_SPI_NCM_PADDEDBORDER / 4] == SS_SPI_PADDEDBORDERWIDTH);
    memset(buf, 0, sizeof buf);
    ((uint32_t *)buf)[0] = SS_SPI_NCM_SIZE_NO_PADDED;
    CHECK(spi(SS_SPI_GETNONCLIENTMETRICS, SS_SPI_NCM_SIZE_NO_PADDED, buf, 0) == 1);
    expect_invalid(SS_SPI_GETNONCLIENTMETRICS, 0, NULL, 0);
    ((uint32_t *)buf)[0] = 0x1F0;
    expect_invalid(SS_SPI_GETNONCLIENTMETRICS, 0, buf, 0);
    ((uint32_t *)buf)[0] = SS_SPI_NCM_SIZE_NO_PADDED;
    expect_invalid(SS_SPI_GETNONCLIENTMETRICS, SS_SPI_NCM_SIZE, buf, 0);

    /* SPI_GETANIMATION / SPI_SETANIMATION: cbSize and uiParam are sizeof(ANIMATIONINFO) */
    CHECK(spi(SS_SPI_GETANIMATION, SS_SPI_ANIMATIONINFO_SIZE, anim, 0) == 1 && anim[1] == SS_SPI_MINANIMATE);
    CHECK(spi(SS_SPI_SETANIMATION, SS_SPI_ANIMATIONINFO_SIZE, anim2, 0) == 1);
    CHECK(spi(SS_SPI_GETANIMATION, SS_SPI_ANIMATIONINFO_SIZE, anim, 0) == 1 && anim[1] == 1);
    anim2[1] = 0;
    CHECK(spi(SS_SPI_SETANIMATION, SS_SPI_ANIMATIONINFO_SIZE, anim2, 0) == 1);
    CHECK(spi(SS_SPI_GETANIMATION, SS_SPI_ANIMATIONINFO_SIZE, anim, 0) == 1 && anim[1] == 0);
    expect_invalid(SS_SPI_GETANIMATION, SS_SPI_ANIMATIONINFO_SIZE, bad, 0);

    /* the drag and tooltip BOOL queries and the font smoothing pair are answered (values of ss_spi.h) */
    v = 0xFFFF;
    CHECK(spi(SS_SPI_GETDRAGFULLWINDOWS, 0, &v, 0) == 1 && v == SS_SPI_DRAGFULLWINDOWS);
    v = 0xFFFF;
    CHECK(spi(SS_SPI_GETTOOLTIPANIMATION, 0, &v, 0) == 1 && v == SS_SPI_TOOLTIPANIMATION);
    v = 0xFFFF;
    CHECK(spi(SS_SPI_GETTOOLTIPFADE, 0, &v, 0) == 1 && v == SS_SPI_TOOLTIPFADE);
    expect_invalid(SS_SPI_GETDRAGFULLWINDOWS, 0, NULL, 0);
    expect_invalid(SS_SPI_GETTOOLTIPANIMATION, 1, &v, 0);
    expect_invalid(SS_SPI_GETTOOLTIPFADE, 0, NULL, 0);

    /* SPI_SETFONTSMOOTHING keeps the flag for this process and SPI_GETFONTSMOOTHING reads it back; pvParam is not used */
    CHECK(spi(SS_SPI_GETFONTSMOOTHING, 0, &v, 0) == 1 && v == SS_SPI_FONTSMOOTHING);
    CHECK(spi(SS_SPI_SETFONTSMOOTHING, 0, NULL, 0) == 1);
    CHECK(spi(SS_SPI_GETFONTSMOOTHING, 0, &v, 0) == 1 && v == 0);
    CHECK(spi(SS_SPI_SETFONTSMOOTHING, 1, &v, 0) == 1);
    CHECK(spi(SS_SPI_GETFONTSMOOTHING, 0, &v, 0) == 1 && v == 1);
    expect_invalid(SS_SPI_SETFONTSMOOTHING, 2, NULL, 0);
    expect_invalid(SS_SPI_GETFONTSMOOTHING, 0, NULL, 0);

    /* every other uiAction fails with FALSE and ERROR_INVALID_PARAMETER: unknown ones, and an unmodelled set action */
    expect_invalid(0x9999, 0, &v, 0);
    expect_invalid(0x101B, 1, NULL, 0);
    return 0;
}
"#;

const CLASS_HARNESS: &str = r#"
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_modules.h"
#include "ss_class.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define WC_STYLE 0u
#define WC_PROC 8u
#define WC_HINST 24u
#define WC_NAME 64u

uint64_t R[16];

void ss_set_last_error(uint32_t code) { (void)code; }
void ss_stop(const char *api, const char *why) { fprintf(stderr, "ss_stop %s: %s\n", api, why); exit(2); }

/* the ASCII case folding of ss_env.c (ss_w_fold, ss_w_icmp), without the rest of ss_env.c */
uint16_t ss_w_fold(uint16_t c) { return c >= 'A' && c <= 'Z' ? (uint16_t)(c + 32) : c; }
int ss_w_icmp(const uint16_t *a, size_t an, const uint16_t *b, size_t bn)
{
    size_t i;

    if (an != bn) return an < bn ? -1 : 1;
    for (i = 0; i < an; i++) {
        uint16_t x = ss_w_fold(a[i]), y = ss_w_fold(b[i]);

        if (x != y) return x < y ? -1 : 1;
    }
    return 0;
}

/* a WNDCLASSW in guest memory (the host memory of this harness) for `name` (units, nul-terminated here) */
static void make_wc(uint8_t wc[72], uint64_t proc, uint64_t hinst, const uint16_t *name)
{
    uint32_t style = 0x3u;
    uint64_t nameptr = (uint64_t)(uintptr_t)name;

    memset(wc, 0, 72);
    memcpy(wc + WC_STYLE, &style, 4);
    memcpy(wc + WC_PROC, &proc, 8);
    memcpy(wc + WC_HINST, &hinst, 8);
    memcpy(wc + WC_NAME, &nameptr, 8);
}

static uint16_t register_w(const uint8_t wc[72])
{
    R[1] = (uint64_t)(uintptr_t)wc;
    ss_imp_RegisterClassW();
    return (uint16_t)R[0];
}

static uint64_t class_info(uint64_t hinst, const uint16_t *name, uint8_t out[72])
{
    R[1] = hinst; R[2] = (uint64_t)(uintptr_t)name; R[8] = (uint64_t)(uintptr_t)out;
    ss_imp_GetClassInfoW();
    return R[0];
}

static uint16_t reg_result;
static uint8_t thread_wc[72];
static void *register_on_other_thread(void *arg)
{
    (void)arg;
    reg_result = register_w(thread_wc);
    return NULL;
}

/* the name with units above 0x7F: "Caf\u00E9 \u3042", nul-terminated */
static const uint16_t name_ja[] = { 'C', 'a', 'f', 0x00E9, ' ', 0x3042, 0 };
static const uint16_t name_a[] = { 'A', 'l', 'p', 'h', 'a', 0 };
static const uint16_t name_thr[] = { 'T', 'h', 'r', 'e', 'a', 'd', 0 };

static uint64_t proc_a = 0x401000u, proc_ja = 0x402000u, proc_thr = 0x403000u;

int main(void)
{
    uint8_t wc[72], out[72];
    uint64_t got, v;
    uint16_t atom_a, atom_ja, atom_thr;
    pthread_t th;
    uint16_t atom_b;
    uint64_t wndproc = 0;

    /* RegisterClassW: a name with units above 0x7F is kept as it is; the name is looked up by name */
    make_wc(wc, proc_ja, SS_EXE_HANDLE, name_ja);
    atom_ja = register_w(wc);
    CHECK(atom_ja >= SS_CLASS_ATOM_FIRST);
    got = class_info(SS_EXE_HANDLE, name_ja, out);
    CHECK(got == 1);
    memcpy(&v, out + WC_PROC, 8);
    CHECK(v == proc_ja);

    /* a class of another thread: the table takes it, the same as from the first thread (the guest's threads run one at a time) */
    make_wc(thread_wc, proc_thr, SS_EXE_HANDLE, name_thr);
    CHECK(pthread_create(&th, NULL, register_on_other_thread, NULL) == 0);
    CHECK(pthread_join(th, NULL) == 0);
    atom_thr = reg_result;
    CHECK(atom_thr >= SS_CLASS_ATOM_FIRST && atom_thr != atom_ja);

    /* GetClassInfoW with an atom: the class of that atom, the same 72 bytes as by name */
    make_wc(wc, proc_a, SS_EXE_HANDLE, name_a);
    atom_a = register_w(wc);
    CHECK(atom_a != 0);
    got = class_info(SS_EXE_HANDLE, (const uint16_t *)(uintptr_t)atom_a, out);
    CHECK(got == 1);
    memcpy(&v, out + WC_PROC, 8);
    CHECK(v == proc_a);
    got = class_info(SS_EXE_HANDLE, (const uint16_t *)(uintptr_t)atom_thr, out);
    CHECK(got == 1);
    memcpy(&v, out + WC_PROC, 8);
    CHECK(v == proc_thr);

    /* an atom that no class of this module has gives NULL (no stop) and leaves the buffer untouched */
    memset(out, 0x5A, sizeof out);
    got = class_info(SS_EXE_HANDLE, (const uint16_t *)(uintptr_t)0xFFFEu, out);
    CHECK(got == 0 && out[0] == 0x5A);

    /* lookup through CreateWindowExW's resolver: by atom and by a non-ASCII name */
    CHECK(ss_class_lookup("CreateWindowExW", (uint64_t)(uintptr_t)name_ja, SS_EXE_HANDLE, &atom_b, &wndproc) == 1);
    CHECK(atom_b == atom_ja && wndproc == proc_ja);
    CHECK(ss_class_lookup("CreateWindowExW", atom_a, SS_EXE_HANDLE, &atom_b, &wndproc) == 1 && wndproc == proc_a);

    /* UnregisterClassW by atom: the atom is no longer found by GetClassInfoW */
    R[1] = atom_a; R[2] = SS_EXE_HANDLE;
    ss_imp_UnregisterClassW();
    CHECK(R[0] == 1);
    CHECK(class_info(SS_EXE_HANDLE, (const uint16_t *)(uintptr_t)atom_a, out) == 0);
    return 0;
}
"#;

#[test]
fn class_table_takes_any_thread_utf16_names_and_atoms() {
    run_harness("class", CLASS_HARNESS, &["ss_class.c"]);
}

#[test]
fn loadcursorw_and_loadimagew_answer_the_sixteen_standard_cursors() {
    run_harness("cursor", CURSOR_HARNESS, &["ss_cursor.c", "ss_loadimage.c"]);
}

#[test]
fn systemparametersinfow_answers_its_forms_and_fails_the_others_without_a_stop() {
    run_harness("spi", SPI_HARNESS, &["ss_spi.c"]);
}

/// SleepConditionVariableCS (ss_wall_heartcore.c): the arguments are handed to ss_thread_wait_cv, a signal answers TRUE and a time-out answers FALSE with
/// ERROR_TIMEOUT. ss_thread_wait_cv is a stand-in here, so this harness checks only the forwarding and the answers; the scheduler's wait itself is run by
/// condvar_scheduler_signals_and_times_out_on_the_virtual_clock_and_takes_the_section_again.
const CONDVAR_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_wall_heartcore.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define ERROR_TIMEOUT 1460u

uint64_t R[16];
static uint32_t last_error;
static int script_result;
static unsigned wait_calls;
static uint64_t seen_cv, seen_cs;
static uint32_t seen_ms;

void ss_set_last_error(uint32_t code) { last_error = code; }
void ss_stop(const char *api, const char *why) { fprintf(stderr, "ss_stop %s: %s\n", api, why); exit(2); }

int ss_thread_wait_cv(const char *api, uint64_t cv, uint64_t cs, uint32_t ms)
{
    (void)api;
    wait_calls++;
    seen_cv = cv;
    seen_cs = cs;
    seen_ms = ms;
    return script_result;
}

static void sleep_cs(uint64_t cv, uint64_t cs, uint32_t ms)
{
    R[1] = cv; R[2] = cs; R[8] = ms; R[9] = 0;
    last_error = 0;
    ss_imp_SleepConditionVariableCS();
}

int main(void)
{
    /* a signal: TRUE, and the wait received the variable, the section and the time-out as given */
    script_result = 1;
    sleep_cs(0x1000, 0x2000, 0xFFFFFFFFu);
    CHECK(R[0] == 1 && last_error == 0);
    CHECK(wait_calls == 1 && seen_cv == 0x1000 && seen_cs == 0x2000 && seen_ms == 0xFFFFFFFFu);

    /* a time-out: FALSE with ERROR_TIMEOUT */
    script_result = 0;
    sleep_cs(0x1000, 0x2000, 5);
    CHECK(R[0] == 0 && last_error == ERROR_TIMEOUT);
    CHECK(wait_calls == 2 && seen_ms == 5);

    /* dwMilliseconds 0 is handed to the wait as 0 and gives the time-out answer */
    sleep_cs(0x1000, 0x2000, 0);
    CHECK(R[0] == 0 && last_error == ERROR_TIMEOUT);
    CHECK(wait_calls == 3 && seen_ms == 0);
    return 0;
}
"#;

#[test]
fn sleepconditionvariablecs_hands_the_wait_to_the_scheduler_and_answers_its_result() {
    // ss_wall_heartcore.c also holds the walls of other units (the wide forms, the registry, the guest calls); this test never calls
    // them, so their references are left unresolved and are not reached.
    run_harness_with_ld(
        "condvar",
        CONDVAR_HARNESS,
        &["ss_wall_heartcore.c"],
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// WakeConditionVariable and WakeAllConditionVariable (ss_sys.c): the variable is handed to ss_thread_wake_cv with the wake-all flag, and R[0] and the
/// variable's bytes are left alone. ss_thread_wake_cv is a recording stand-in here; the scheduler's wake is run by the scheduler harness below.
const WAKE_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_sys.h"
#include "ss_thread.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static unsigned wake_calls;
static uint64_t seen_cv;
static int seen_all;

void ss_set_last_error(uint32_t code) { (void)code; }
void ss_stop(const char *api, const char *why) { fprintf(stderr, "ss_stop %s: %s\n", api, why); exit(2); }
void ss_thread_wake_cv(uint64_t cv, int all)
{
    wake_calls++;
    seen_cv = cv;
    seen_all = all;
}

int main(void)
{
    R[0] = 0x55;
    R[1] = 0x1000;
    ss_imp_WakeConditionVariable();
    CHECK(wake_calls == 1 && seen_cv == 0x1000 && seen_all == 0);
    CHECK(R[0] == 0x55);

    R[1] = 0x2000;
    ss_imp_WakeAllConditionVariable();
    CHECK(wake_calls == 2 && seen_cv == 0x2000 && seen_all == 1);
    CHECK(R[0] == 0x55);
    return 0;
}
"#;

#[test]
fn wakeconditionvariable_and_wakeallconditionvariable_hand_the_variable_to_the_scheduler() {
    run_harness_with_ld(
        "wake",
        WAKE_HARNESS,
        &["ss_sys.c"],
        &[],
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// The ConditionVariable family on the real scheduler: ss_thread.c is included (its wait, wake, time-out and section hand-over run as they do in the
/// runtime) and ss_wall_heartcore.c supplies SleepConditionVariableCS. Only the host services that the scheduler reaches outside it are stubbed (the
/// clock, the guest stack, the section owner). argv[1] names a scenario; each one runs in its own process, since the scheduler is process-wide.
const CONDVAR_SCHED_HARNESS: &str = r#"
#include "ss_thread.c"
#include "ss_wall_heartcore.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

uint64_t R[16];
ss_eflags FL;
ss_xmm X[16];
_Thread_local ss_f80 ss_x87_r[8];
_Thread_local ss_x87_state ss_x87;
_Thread_local int ss_is_os_worker;

#define CHECK(c) do { if (!(c)) { fprintf(stderr, "%s:%d: CHECK(%s) failed\n", __FILE__, __LINE__, #c); exit(1); } } while (0)

static uint32_t g_last_err;
static uint64_t g_vclock = SS_CLOCK_START_MS * SS_TICKS_PER_MS;
static unsigned g_cb_depth = 1u;
static uint64_t held_cs;
static unsigned take_calls, enter_calls, leave_calls;
static uint64_t last_left_cs;

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "ss_stop %s: %s\n", api ? api : "", why ? why : "");
    exit(2);
}
void ss_stop_process_end(const char *api, const char *why) { ss_stop(api, why); }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }
void ss_set_last_error(uint32_t code) { g_last_err = code; }
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9) { (void)va; (void)rcx; (void)rdx; (void)r8; (void)r9; return 0; }
unsigned ss_callback_depth(void) { return g_cb_depth; }
void ss_callback_depth_set(unsigned d) { g_cb_depth = d; }
uint64_t ss_sys_clock_ticks(void) { return g_vclock; }
void ss_sys_clock_advance_to(uint64_t ticks) { if (ticks > g_vclock) g_vclock = ticks; }
int ss_sys_cs_try_take(uint64_t addr, unsigned thread)
{
    (void)thread;
    take_calls++;
    if (take_calls > 1000000u) ss_stop("scheduler", "the scheduler spins: a wait that is not satisfied is polled again and the virtual clock does not move");
    return addr != held_cs;
}
void ss_imp_LeaveCriticalSection(void) { leave_calls++; last_left_cs = R[1]; }
void ss_imp_EnterCriticalSection(void) { enter_calls++; }
void ss_vfs_add_close_hook(int (*hook)(uint64_t h)) { (void)hook; }
int ss_event_wait_state(uint64_t h, int consume) { (void)h; (void)consume; return -1; }
int ss_event_wait_os(uint64_t h, uint32_t ms) { (void)h; (void)ms; return -1; }
uint32_t *ss_event_multi_futex(uint32_t **waiters_out) { if (waiters_out) *waiters_out = NULL; return NULL; }
double ss_audio_now_ms(void) { return -1.0; }
int ss_audio_paced(void) { return 0; }
int ss_audio_wait_until(uint64_t dl) { (void)dl; return 2; }
int ss_thread_idle_hook(uint64_t now, uint64_t next, uint64_t *adv) { (void)now; (void)next; (void)adv; CHECK(0); return 0; }
void ss_audio_switch_note(unsigned from, unsigned to) { (void)from; (void)to; }
void ss_imp_VirtualAlloc(void) { R[0] = (uint64_t)(uintptr_t)calloc(1, R[2] ? (size_t)R[2] : 4096u); }
void ss_imp_VirtualFree(void) { R[0] = 1u; }

#define WAIT_SLOTS 4
struct wait_spec { uint64_t cv, cs; uint32_t ms; uint64_t result; uint32_t err; };
static struct wait_spec spec[WAIT_SLOTS];

static void waiter(uint64_t k)
{
    struct wait_spec *s = &spec[k];

    R[1] = s->cv;
    R[2] = s->cs;
    R[8] = s->ms;
    g_last_err = 0;
    ss_imp_SleepConditionVariableCS();
    s->result = R[0];
    s->err = g_last_err;
}

static void wait_until_waiting(uint64_t h)
{
    int i = handle_index(h);
    unsigned n;

    CHECK(i > 0);
    for (n = 0; T[i].state != T_WAITING; n++) {
        CHECK(n < 10000u);
        ss_thread_sleep("main", 1);
    }
}

static void wait_until_done(uint64_t h)
{
    unsigned n;

    for (n = 0; !ss_thread_is_done((unsigned)handle_index(h)); n++) {
        CHECK(n < 10000u);
        ss_thread_sleep("main", 1);
    }
}

static void scenario_alone_timeout(void)
{
    uint64_t t0 = ss_sys_clock_ticks();

    R[1] = 0x1000; R[2] = 0x2000; R[8] = 5; g_last_err = 0;
    ss_imp_SleepConditionVariableCS();
    CHECK(R[0] == 0 && g_last_err == 1460u);
    CHECK(ss_sys_clock_ticks() - t0 >= 5u * SS_TICKS_PER_MS);
    CHECK(leave_calls == 1 && last_left_cs == 0x2000 && take_calls >= 1);
}

static void scenario_zero_timeout(void)
{
    uint64_t t0 = ss_sys_clock_ticks();

    R[1] = 0x1000; R[2] = 0x2000; R[8] = 0; g_last_err = 0;
    ss_imp_SleepConditionVariableCS();
    CHECK(R[0] == 0 && g_last_err == 1460u);
    CHECK(leave_calls == 1 && enter_calls == 1 && last_left_cs == 0x2000);
    CHECK(ss_sys_clock_ticks() == t0);
}

static void scenario_signal(void)
{
    uint64_t h;

    spec[0] = (struct wait_spec){ 0x1000, 0x2000, INFINITE_, 0, 0 };
    h = ss_thread_spawn(waiter, 0);
    CHECK(h != 0);
    wait_until_waiting(h);
    CHECK(leave_calls == 1 && last_left_cs == 0x2000);
    ss_thread_wake_cv(0x1000, 0);
    wait_until_done(h);
    CHECK(spec[0].result == 1 && spec[0].err == 0);
    CHECK(enter_calls == 0 && take_calls >= 1);
}

/* The waker still holds the section when it signals: the waiter takes the section again only after the waker leaves it. */
static void scenario_signal_section_held(void)
{
    uint64_t h;

    spec[0] = (struct wait_spec){ 0x1000, 0x2000, INFINITE_, 0, 0 };
    h = ss_thread_spawn(waiter, 0);
    CHECK(h != 0);
    wait_until_waiting(h);
    held_cs = 0x2000;
    ss_thread_wake_cv(0x1000, 0);
    CHECK(T[handle_index(h)].state == T_WAITING);
    held_cs = 0;
    ss_thread_wake_cs(0x2000);
    wait_until_done(h);
    CHECK(spec[0].result == 1 && spec[0].err == 0);
}

static void scenario_wake_one(void)
{
    uint64_t h0, h1;

    spec[0] = (struct wait_spec){ 0x3000, 0x2000, INFINITE_, 0, 0 };
    spec[1] = (struct wait_spec){ 0x3000, 0x2000, 50, 0, 0 };
    h0 = ss_thread_spawn(waiter, 0);
    CHECK(h0 != 0);
    wait_until_waiting(h0);
    h1 = ss_thread_spawn(waiter, 1);
    CHECK(h1 != 0);
    wait_until_waiting(h1);
    ss_thread_wake_cv(0x3000, 0);
    wait_until_done(h0);
    wait_until_done(h1);
    CHECK(spec[0].result == 1 && spec[0].err == 0);
    CHECK(spec[1].result == 0 && spec[1].err == 1460u);
}

static void scenario_wake_all(void)
{
    uint64_t h0, h1;

    spec[0] = (struct wait_spec){ 0x3000, 0x2000, INFINITE_, 0, 0 };
    spec[1] = (struct wait_spec){ 0x3000, 0x2000, INFINITE_, 0, 0 };
    h0 = ss_thread_spawn(waiter, 0);
    CHECK(h0 != 0);
    wait_until_waiting(h0);
    h1 = ss_thread_spawn(waiter, 1);
    CHECK(h1 != 0);
    wait_until_waiting(h1);
    ss_thread_wake_cv(0x3000, 1);
    wait_until_done(h0);
    wait_until_done(h1);
    CHECK(spec[0].result == 1 && spec[0].err == 0);
    CHECK(spec[1].result == 1 && spec[1].err == 0);
}

static void scenario_timeout_with_others(void)
{
    uint64_t t0 = ss_sys_clock_ticks(), h;

    spec[0] = (struct wait_spec){ 0x1000, 0x2000, 50, 0, 0 };
    h = ss_thread_spawn(waiter, 0);
    CHECK(h != 0);
    wait_until_done(h);
    CHECK(spec[0].result == 0 && spec[0].err == 1460u);
    CHECK(ss_sys_clock_ticks() - t0 >= 50u * SS_TICKS_PER_MS);
    CHECK(enter_calls == 0 && take_calls >= 1);
}

/* A time-out passes while another thread holds the section: the waiter has left the variable with result 0 and no deadline, so the clock moves on to the
 * holder's own wake (its Sleep) instead of spinning at the time-out, and the waiter takes the section again when the holder leaves it. */
static void scenario_timeout_section_held(void)
{
    uint64_t t0 = ss_sys_clock_ticks(), h;

    spec[0] = (struct wait_spec){ 0x1000, 0x2000, 5, 0, 0 };
    held_cs = 0x2000;
    h = ss_thread_spawn(waiter, 0);
    CHECK(h != 0);
    wait_until_waiting(h);
    ss_thread_sleep("main", 100);
    CHECK(ss_sys_clock_ticks() - t0 >= 100u * SS_TICKS_PER_MS);
    CHECK(T[handle_index(h)].state == T_WAITING);
    held_cs = 0;
    ss_thread_wake_cs(0x2000);
    wait_until_done(h);
    CHECK(spec[0].result == 0 && spec[0].err == 1460u);
}

/* An OS worker thread wakes a variable that nothing waits on: nothing happens. */
static void scenario_os_worker_no_waiter(void)
{
    ss_is_os_worker = 1;
    ss_thread_wake_cv(0x1000, 1);
    ss_thread_wake_cv(0x1000, 0);
    ss_is_os_worker = 0;
    CHECK(take_calls == 0 && leave_calls == 0);
}

/* An OS worker thread wakes a variable that a cooperative thread waits on: the cross-thread path is not modelled, so the run stops by name. */
static void scenario_os_worker_with_waiter(void)
{
    uint64_t h;

    spec[0] = (struct wait_spec){ 0x1000, 0x2000, INFINITE_, 0, 0 };
    h = ss_thread_spawn(waiter, 0);
    CHECK(h != 0);
    wait_until_waiting(h);
    ss_is_os_worker = 1;
    ss_thread_wake_cv(0x1000, 0);
    CHECK(0);
}

int main(int argc, char **argv)
{
    if (argc != 2) return 2;
    if (strcmp(argv[1], "alone-timeout") == 0) scenario_alone_timeout();
    else if (strcmp(argv[1], "zero-timeout") == 0) scenario_zero_timeout();
    else if (strcmp(argv[1], "signal") == 0) scenario_signal();
    else if (strcmp(argv[1], "signal-section-held") == 0) scenario_signal_section_held();
    else if (strcmp(argv[1], "wake-one") == 0) scenario_wake_one();
    else if (strcmp(argv[1], "wake-all") == 0) scenario_wake_all();
    else if (strcmp(argv[1], "timeout-with-others") == 0) scenario_timeout_with_others();
    else if (strcmp(argv[1], "timeout-section-held") == 0) scenario_timeout_section_held();
    else if (strcmp(argv[1], "os-worker-no-waiter") == 0) scenario_os_worker_no_waiter();
    else if (strcmp(argv[1], "os-worker-with-waiter") == 0) scenario_os_worker_with_waiter();
    else return 2;
    printf("ok\n");
    return 0;
}
"#;

/// Compiles CONDVAR_SCHED_HARNESS with ss_wall_heartcore.c and runs one scenario in its own process; the status is not asserted here.
fn run_condvar_scheduler(scenario: &str) -> std::process::Output {
    let runtime_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime");
    let tmp = PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
    let stem = format!("win_family_condvar_{scenario}_{}", std::process::id());
    let c_path = tmp.join(format!("{stem}.c"));
    let bin_path = tmp.join(format!("{stem}.bin"));
    let _cleanup = TempFiles(vec![c_path.clone(), bin_path.clone()]);
    fs::write(&c_path, CONDVAR_SCHED_HARNESS).expect("write the condition variable scheduler harness");

    let compile = Command::new("cc")
        .args([
            "-std=gnu11",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-Wno-attributes",
            "-Wno-clobbered",
            "-Wno-deprecated-declarations",
            "-Wno-maybe-uninitialized",
            "-Wno-unused-parameter",
        ])
        .arg(format!("-I{}", runtime_dir.display()))
        .arg(&c_path)
        .arg(runtime_dir.join("ss_wall_heartcore.c"))
        .args(["-no-pie", "-lpthread", "-lm", "-Wl,--unresolved-symbols=ignore-all"])
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke cc to compile the condition variable scheduler harness");
    assert!(
        compile.status.success(),
        "cc failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
        compile.status,
        String::from_utf8_lossy(&compile.stdout),
        String::from_utf8_lossy(&compile.stderr),
    );

    Command::new(&bin_path)
        .arg(scenario)
        .output()
        .expect("run the condition variable scheduler harness")
}

#[test]
fn condvar_scheduler_signals_and_times_out_on_the_virtual_clock_and_takes_the_section_again() {
    for scenario in [
        "alone-timeout",
        "zero-timeout",
        "signal",
        "signal-section-held",
        "wake-one",
        "wake-all",
        "timeout-with-others",
        "timeout-section-held",
        "os-worker-no-waiter",
    ] {
        let run = run_condvar_scheduler(scenario);
        assert!(
            run.status.success(),
            "condition variable scheduler scenario {scenario} failed (status {:?}):\nstdout:\n{}\nstderr:\n{}",
            run.status,
            String::from_utf8_lossy(&run.stdout),
            String::from_utf8_lossy(&run.stderr),
        );
    }
}

#[test]
fn condvar_os_worker_wake_stops_by_name_only_when_a_cooperative_thread_waits() {
    let run = run_condvar_scheduler("os-worker-with-waiter");
    assert_eq!(
        run.status.code(),
        Some(2),
        "a wake from an OS worker thread with a cooperative waiter must stop the run:\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        stderr.contains("WakeConditionVariable"),
        "the stop must name the wake call:\n{stderr}"
    );
}

/// LoadIconW (ss_gdi.c): the seven standard IDI_* identifiers are answered with one shared handle each, and any other identifier fails with NULL and
/// ERROR_RESOURCE_TYPE_NOT_FOUND. ss_gdi.c references the raster units, which this path does not reach, so they are left unresolved.
const ICON_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_gdi.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define ERROR_RESOURCE_TYPE_NOT_FOUND 1813u

uint64_t R[16];
static uint32_t last_error;
static uint64_t frame[8];

void ss_set_last_error(uint32_t code) { last_error = code; }
void ss_stop(const char *api, const char *why) { fprintf(stderr, "ss_stop %s: %s\n", api, why); exit(2); }
uint16_t ss_w_fold(uint16_t c) { return c >= 'A' && c <= 'Z' ? (uint16_t)(c + 32) : c; }

static const uint64_t standard[7] = {
    SS_GDI_IDI_APPLICATION, SS_GDI_IDI_HAND, SS_GDI_IDI_QUESTION, SS_GDI_IDI_EXCLAMATION,
    SS_GDI_IDI_ASTERISK, SS_GDI_IDI_WINLOGO, SS_GDI_IDI_SHIELD,
};

static uint64_t load_icon(uint64_t name)
{
    R[1] = 0; R[2] = name; R[4] = (uint64_t)(uintptr_t)frame;
    last_error = 0;
    ss_imp_LoadIconW();
    return R[0];
}

int main(void)
{
    static const uint64_t undefined[] = { 0, 1, 32511, 32519, 32640, 0xFFFFu };
    uint64_t handles[7];
    unsigned i, j;

    for (i = 0; i < 7; i++) {
        handles[i] = load_icon(standard[i]);
        CHECK(handles[i] != 0 && last_error == 0);
    }
    for (i = 0; i < 7; i++)
        for (j = 0; j < i; j++) CHECK(handles[i] != handles[j]);
    for (i = 0; i < 7; i++) CHECK(load_icon(standard[i]) == handles[i]);

    for (i = 0; i < sizeof undefined / sizeof undefined[0]; i++) {
        CHECK(load_icon(undefined[i]) == 0 && last_error == ERROR_RESOURCE_TYPE_NOT_FOUND);
    }
    return 0;
}
"#;

#[test]
fn loadiconw_answers_the_seven_standard_icons_and_fails_the_others() {
    run_harness_with_ld(
        "icon",
        ICON_HARNESS,
        &["ss_gdi.c"],
        &["-Wno-unused-function"],
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// LoadImageW and LoadImageA with IMAGE_ICON (ss_loadimage.c): hInst NULL and the seven standard IDI_* identifiers give the handles LoadIconW gives,
/// and any other identifier fails with NULL and ERROR_RESOURCE_TYPE_NOT_FOUND. Linked with ss_gdi.c (the table of the handles) as ICON_HARNESS is.
const LOADIMAGE_ICON_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_gdi.h"
#include "ss_loadimage.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define ERROR_RESOURCE_TYPE_NOT_FOUND 1813u

uint64_t R[16];
static uint32_t last_error;
static uint64_t frame[8];

void ss_set_last_error(uint32_t code) { last_error = code; }
void ss_stop(const char *api, const char *why) { fprintf(stderr, "ss_stop %s: %s\n", api, why); exit(2); }
uint16_t ss_w_fold(uint16_t c) { return c >= 'A' && c <= 'Z' ? (uint16_t)(c + 32) : c; }
int ss_res_cursor_group_ok(const char *api, uint32_t id) { (void)api; (void)id; return 0; }
int ss_res_cursor_group_ok_at(const char *api, uint64_t base, uint32_t id) { (void)api; (void)base; (void)id; return 0; }

static const uint64_t standard[7] = {
    SS_GDI_IDI_APPLICATION, SS_GDI_IDI_HAND, SS_GDI_IDI_QUESTION, SS_GDI_IDI_EXCLAMATION,
    SS_GDI_IDI_ASTERISK, SS_GDI_IDI_WINLOGO, SS_GDI_IDI_SHIELD,
};

static uint64_t load_icon(uint64_t name)
{
    R[1] = 0; R[2] = name; R[4] = (uint64_t)(uintptr_t)frame;
    last_error = 0;
    ss_imp_LoadIconW();
    return R[0];
}

/* LoadImageW(hinst, name, IMAGE_ICON, cx, cy, fuLoad): cx in r9, cy and fuLoad at [rsp+0x28] and [rsp+0x30] */
static uint64_t load_image_icon(uint64_t name, uint64_t cx, uint64_t cy, uint64_t fu)
{
    R[1] = 0; R[2] = name; R[8] = SS_IMAGE_ICON; R[9] = cx; R[4] = (uint64_t)(uintptr_t)frame;
    frame[5] = cy; frame[6] = fu;
    last_error = 0;
    ss_imp_LoadImageW();
    return R[0];
}

static uint64_t load_image_icon_a(uint64_t name, uint64_t cx, uint64_t cy, uint64_t fu)
{
    R[1] = 0; R[2] = name; R[8] = SS_IMAGE_ICON; R[9] = cx; R[4] = (uint64_t)(uintptr_t)frame;
    frame[5] = cy; frame[6] = fu;
    last_error = 0;
    ss_imp_LoadImageA();
    return R[0];
}

int main(void)
{
    static const uint64_t undefined[] = { 0, 1, 32511, 32519, 32640, 0xFFFFu };
    uint64_t handles[7];
    unsigned i, j;

    for (i = 0; i < 7; i++) {
        handles[i] = load_icon(standard[i]);
        CHECK(handles[i] != 0 && last_error == 0);
    }
    for (i = 0; i < 7; i++)
        for (j = 0; j < i; j++) CHECK(handles[i] != handles[j]);

    for (i = 0; i < 7; i++) {
        CHECK(load_image_icon(standard[i], 32, 32, SS_LR_SHARED) == handles[i] && last_error == 0);
        CHECK(load_image_icon_a(standard[i], 32, 32, SS_LR_SHARED) == handles[i] && last_error == 0);
    }

    for (i = 0; i < sizeof undefined / sizeof undefined[0]; i++) {
        CHECK(load_image_icon(undefined[i], 32, 32, SS_LR_SHARED) == 0 && last_error == ERROR_RESOURCE_TYPE_NOT_FOUND);
        CHECK(load_image_icon_a(undefined[i], 32, 32, SS_LR_SHARED) == 0 && last_error == ERROR_RESOURCE_TYPE_NOT_FOUND);
    }
    return 0;
}
"#;

#[test]
fn loadimagew_answers_the_standard_icons_as_loadiconw_does() {
    run_harness_with_ld(
        "loadimage_icon",
        LOADIMAGE_ICON_HARNESS,
        &["ss_gdi.c", "ss_loadimage.c", "ss_cursor.c"],
        &["-Wno-unused-function"],
        &["-Wl,--unresolved-symbols=ignore-all"],
    );
}

/// CreateWindowExW (ss_win.c, ss_class.c): a message-only window (HWND_MESSAGE) takes any dwStyle and dwExStyle, is never visible even with WS_VISIBLE,
/// and the class is found by its atom; a top-level window takes a non-NULL hMenu. ss_win.c references the other units through weak symbols, as in
/// the window menu harness of c_runtime_fixes.rs.
const CREATEWINDOW_HARNESS: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_callback.h"
#include "ss_dispatch.h"
#include "ss_modules.h"
#include "ss_class.h"
#include "ss_win.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

uint64_t R[16];
static _Alignas(16) uint64_t gstack[512];
static uint16_t class_name[] = { 'M', 'S', 'G', 0 };
static unsigned showwindow_messages;

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "ss_stop %s: %s\n", api ? api : "", why ? why : "");
    exit(2);
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_set_last_error(uint32_t code)
{
    (void)code;
}

unsigned ss_callback_depth(void)
{
    return 0;
}

const uint64_t ss_dispatch_count = 0;
const ss_fn_entry ss_dispatch_table[1] = { { 0 } };

/* The guest's window procedure answers WM_NCCREATE with TRUE and the other messages with 0 (rdx is the message). */
uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va;
    (void)rcx;
    (void)r8;
    (void)r9;
    if (rdx == SS_WM_SHOWWINDOW) ++showwindow_messages;
    return rdx == 0x0081u ? 1u : 0u;
}

/* A loaded real module (ss_realmod.h): its handle is its base, and the classes it registers are looked up under that handle. */
#define REALMOD_BASE UINT64_C(0x180000000)
int ss_realmod_find(const char *name)
{
    (void)name;
    return -1;
}
int ss_realmod_find_handle(uint64_t h)
{
    return h == REALMOD_BASE ? 0 : -1;
}

/* The CP_ACP conversion (ss_locale.c) is not linked: the strings of this harness are ASCII, which convert unit for unit. */
int64_t ss_acp_to_wide(const uint8_t *src, size_t n, uint16_t *dst)
{
    size_t i;

    if (dst) {
        for (i = 0; i < n; i++) dst[i] = src[i];
    }
    return (int64_t)n;
}

uint16_t ss_w_fold(uint16_t c)
{
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + ('a' - 'A')) : c;
}

int ss_w_icmp(const uint16_t *a, size_t an, const uint16_t *b, size_t bn)
{
    size_t i, n = an < bn ? an : bn;

    for (i = 0; i < n; i++) {
        uint16_t x = ss_w_fold(a[i]), y = ss_w_fold(b[i]);

        if (x != y) return x < y ? -1 : 1;
    }
    return an < bn ? -1 : (an > bn ? 1 : 0);
}

void ss_imp_CreateWindowExA(void);

/* Registers the class `name` of module `hinst` (RegisterClassW); the class proc is fixed. */
static uint16_t register_class(uint64_t hinst, const uint16_t *name)
{
    uint8_t wc[SS_CLASS_WNDCLASSW_SIZE];
    uint32_t style = 0x0003u;
    uint64_t proc = 0x405000u, nameptr = (uint64_t)(uintptr_t)name;

    memset(wc, 0, sizeof wc);
    memcpy(wc + 0, &style, 4);
    memcpy(wc + 8, &proc, 8);
    memcpy(wc + 24, &hinst, 8);
    memcpy(wc + 64, &nameptr, 8);
    R[1] = (uint64_t)(uintptr_t)wc;
    ss_imp_RegisterClassW();
    CHECK(R[0] != 0u);
    return (uint16_t)R[0];
}

/* The arguments of the 5th on are in the guest stack (sp + 0x28 + 8 * (n - 5)): x, y, nWidth, nHeight, hWndParent, hMenu, hInstance, lpParam. entry is
 * CreateWindowExW or CreateWindowExA (the same registers; the strings are an UTF-16 or an ANSI buffer). */
static uint64_t create_window_via(void (*entry)(void), uint64_t ex, uint64_t classname, uint64_t wname, uint32_t style, uint64_t parent, uint64_t menu,
                                  uint64_t hinst)
{
    uint64_t sp = (uint64_t)(uintptr_t)&gstack[256];
    uint64_t *a = (uint64_t *)(uintptr_t)sp;

    memset(gstack, 0, sizeof gstack);
    a[9] = parent;
    a[10] = menu;
    a[11] = hinst;
    R[1] = ex;
    R[2] = classname;
    R[4] = sp;
    R[8] = wname;
    R[9] = style;
    entry();
    return R[0];
}

static uint64_t create_window(uint64_t ex, uint64_t classname, uint32_t style, uint64_t parent, uint64_t menu, uint64_t hinst)
{
    return create_window_via(ss_imp_CreateWindowExW, ex, classname, 0, style, parent, menu, hinst);
}

static uint64_t visible(uint64_t h)
{
    R[1] = h;
    ss_imp_IsWindowVisible();
    return R[0];
}

static uint64_t show_window(uint64_t h, int cmd)
{
    R[1] = h;
    R[2] = (uint64_t)cmd;
    ss_imp_ShowWindow();
    return R[0];
}

int main(void)
{
    uint16_t atom = register_class(SS_EXE_HANDLE, class_name);
    uint16_t mod_name[] = { 'M', 'O', 'D', 0 };
    uint64_t h, top;

    /* a message-only window with any dwStyle and dwExStyle: created, and WS_VISIBLE does not show it (Learn: Message-Only Windows) */
    h = create_window(0xFFFFFFFFu, (uint64_t)(uintptr_t)class_name, 0xBFFFFFFFu, SS_HWND_MESSAGE, 0, SS_EXE_HANDLE);
    CHECK(h != 0);
    CHECK(ss_win_hwnd_is_live(h) == 1);
    CHECK(visible(h) == 0);

    /* WS_CHILD (bit 30) with HWND_MESSAGE: a message-only window is not a child of a window, so the child form is kept as given and hMenu is its identifier */
    h = create_window(0, (uint64_t)(uintptr_t)class_name, SS_WS_CHILD | SS_WS_VISIBLE, SS_HWND_MESSAGE, 0x6000u, SS_EXE_HANDLE);
    CHECK(h != 0 && ss_win_hwnd_is_live(h) == 1 && visible(h) == 0);

    h = create_window(0, (uint64_t)(uintptr_t)class_name, SS_WS_VISIBLE | SS_WS_POPUP, SS_HWND_MESSAGE, 0, SS_EXE_HANDLE);
    CHECK(h != 0 && visible(h) == 0);
    CHECK(showwindow_messages == 0);
    {
        uint64_t was_visible = show_window(h, SS_SW_HIDE);
        CHECK(showwindow_messages == 0);
        CHECK(was_visible == 0 && visible(h) == 0);
    }
    CHECK(show_window(h, SS_SW_SHOW) == 0);
    CHECK(showwindow_messages == 0 && visible(h) == 0);

    /* the class by its atom, as CreateWindowExW takes it (lpClassName holds the atom) */
    h = create_window(0, (uint64_t)atom, 0, SS_HWND_MESSAGE, 0, SS_EXE_HANDLE);
    CHECK(h != 0 && ss_win_hwnd_is_live(h) == 1);

    /* a top-level window with a non-NULL hMenu is created and the menu is kept (no stop) */
    top = create_window(0, (uint64_t)(uintptr_t)class_name, 0, 0, 0x5000u, SS_EXE_HANDLE);
    CHECK(top != 0 && ss_win_hwnd_is_live(top) == 1);

    /* the hInstance of a loaded real module owns the classes it registers (RegisterClassW and CreateWindowExW accept it) */
    register_class(REALMOD_BASE, mod_name);
    h = create_window(0, (uint64_t)(uintptr_t)mod_name, 0, SS_HWND_MESSAGE, 0, REALMOD_BASE);
    CHECK(h != 0 && ss_win_hwnd_is_live(h) == 1);

    /* CreateWindowExA (ss_wall_vital.c): the ANSI class name and title are converted to UTF-16 and CreateWindowExW makes the window, with the same forms */
    h = create_window_via(ss_imp_CreateWindowExA, 0, (uint64_t)(uintptr_t)"MSG", (uint64_t)(uintptr_t)"title", SS_WS_CHILD | SS_WS_VISIBLE, SS_HWND_MESSAGE,
                          0x7000u, SS_EXE_HANDLE);
    CHECK(h != 0 && ss_win_hwnd_is_live(h) == 1 && visible(h) == 0);
    h = create_window_via(ss_imp_CreateWindowExA, 0, (uint64_t)(uintptr_t)"MSG", 0, 0, 0, 0x5000u, SS_EXE_HANDLE);
    CHECK(h != 0 && ss_win_hwnd_is_live(h) == 1);
    return 0;
}
"#;

#[test]
fn createwindowexw_and_a_take_message_only_windows_with_any_styles_menus_and_module_handles() {
    run_harness_with_ld(
        "createwindow",
        CREATEWINDOW_HARNESS,
        &["ss_win.c", "ss_class.c", "ss_wall_vital.c"],
        &["-Wno-sign-compare"],
        &["-no-pie", "-lm", "-Wl,--unresolved-symbols=ignore-all"],
    );
}
