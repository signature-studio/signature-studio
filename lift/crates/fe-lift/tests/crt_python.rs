//! Tests for the imports of Shared\Python\python312.dll that the runtime answers by name (Issue #1386, the 6th attempt): runtime/fle_crt.c,
//! fle_env.c, fle_event.c, fle_vfs.c and fle_unmodelled.c. The expected values come from the Microsoft pages (the UCRT functions
//! `_umask`, `_locking`, `strftime`, `clock`, `_timezone`, `_daylight`, `_wputenv`, `_sys_errlist`, `_sys_nerr`, `_doserrno`,
//! `GetActiveProcessorCount`, `CreateEventA`, `MoveFileExW`) or from the host's C library where the page gives the same result.
//! An import that no row answers with a value stops the run by name: the test checks the message.

mod fsx_common;
use fsx_common::PRELUDE;

use std::path::PathBuf;
use std::process::Command;

fn rt_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../runtime")
}

/// The runtime files these functions need (the list of fsx_common's `run`, plus the files of the answers here).
const FILES: [&str; 16] = [
    "fle_crt.c", "fle_env.c", "fle_event.c", "fle_vfs.c", "fle_unmodelled.c", "fle_reg.c", "fle_imports.c", "fle_glob.c", "fle_modules.c",
    "fle_string.c", "fle_load.c", "fle_time.c", "fle_host.c", "fle_callback.c", "fle_proc.c", "fle_sys.c",
];

/// The runtime functions the bodies call (the rows of the import table declare them the same way).
const DECLS: &str = r#"
#include "fle_sse.h"
#include "fle_dispatch.h"
#include "fle_event.h"
#include "fle_sys.h"
fle_xmm X[16];
const fle_fn_entry fle_dispatch_table[1] = { { 0, 0 } };
const uint64_t fle_dispatch_count = 0;
void fle_imp_CreateWaitableTimerExW(void); void fle_imp_CreateWaitableTimerW(void); void fle_imp_SetWaitableTimerEx(void);
void fle_imp_SetWaitableTimer(void); void fle_imp_CancelWaitableTimer(void);
void fle_imp___sys_nerr(void); void fle_imp___sys_errlist(void); void fle_imp___doserrno(void);
void fle_imp___timezone(void); void fle_imp___daylight(void); void fle_imp_clock(void); void fle_imp_strftime(void);
void fle_imp__umask(void); void fle_imp__locking(void); void fle_imp__kbhit(void); void fle_imp__wputenv(void);
void fle_imp_GetActiveProcessorCount(void); void fle_imp_CreateEventA(void); void fle_imp_GetEnvironmentVariableW(void);
void fle_imp__errno(void); void fle_imp__wexecv(void); void fle_imp__getch(void); void fle_imp_GetProcessTimes(void);
void fle_imp_WS2_32_ord7(void);
void fle_imp__dup(void); void fle_imp__dup2(void); void fle_imp__cexit(void); void fle_imp__write(void);
void fle_imp_CreateFileW(void); void fle_imp_WriteFile(void); void fle_imp_CloseHandle(void); void fle_imp__wfopen(void);
void fle_imp_fgets(void); void fle_imp_fread(void); void fle_imp_getc(void); void fle_imp_fclose(void);
void fle_imp_PathCchSkipRoot(void);
static void esc_show(const void *p, size_t n) {
    const unsigned char *s = p;
    size_t q;
    for (q = 0; q < n; q++) {
        if (s[q] == 13) printf("<CR>");
        else if (s[q] == 10) printf("<LF>");
        else if (s[q] >= 0x80) printf("<%02x>", s[q]);
        else putchar(s[q]);
    }
    printf("\n");
}
"#;

struct Run {
    stdout: String,
    stderr: String,
    ok: bool,
}

fn run(name: &str, body: &str) -> Run {
    let rt = rt_dir();
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../out-crt-python");
    std::fs::create_dir_all(dir.join("tmp")).unwrap();
    let c = dir.join(format!("{name}.c"));
    let exe = dir.join(name);
    let src = format!("#include <time.h>\n{PRELUDE}\n{DECLS}\nint main(void)\n{{\n{body}\n    return 0;\n}}\n");
    std::fs::write(&c, src).unwrap();
    let mut cmd = Command::new("clang");
    cmd.args(["-O0", "-std=gnu11", "-w", "-fno-builtin", "-fPIE", "-I"]).arg(&rt);
    for f in FILES {
        cmd.arg(rt.join(f));
    }
    let cc = cmd.arg("-o").arg(&exe).arg(&c).arg("-lm").output().expect("clang not found");
    assert!(cc.status.success(), "clang failed for {name}: {}", String::from_utf8_lossy(&cc.stderr));
    let r = Command::new(&exe).env("TMPDIR", dir.join("tmp")).output().expect("run failed");
    Run { stdout: String::from_utf8_lossy(&r.stdout).to_string(), stderr: String::from_utf8_lossy(&r.stderr).to_string(), ok: r.status.success() }
}

fn lines(name: &str, body: &str) -> Vec<String> {
    let o = run(name, body);
    assert!(o.ok, "{name} did not exit normally: {}\n{}", o.stderr, o.stdout);
    o.stdout.lines().map(|s| s.to_string()).collect()
}

#[test]
fn sys_errlist_entries_are_eight_bytes_as_the_guest_reads_them() {
    // Issue #1386: python312's strerror path reads the table as 8-byte pointers (`mov rcx,[rax+rdi*8]`), but the runtime is compiled to wasm32, where a
    // `const char *` is 4 bytes: the guest got two packed pointers, and PyUnicode_FromString trapped on the bad address. The host test below cannot
    // see the width (its pointers are 8 bytes), so the table's element type is pinned in the source.
    let src = std::fs::read_to_string(rt_dir().join("fle_crt.c")).unwrap();
    assert!(src.contains("static uint64_t crt_sys_errlist_64[43]"), "the errno table handed to the guest must have 8-byte entries");
    assert!(!src.contains("R[0] = (uint64_t)(uintptr_t)crt_sys_errlist_v;"), "the table is copied to the 8-byte entries before its address is returned");
}

#[test]
fn sys_nerr_and_sys_errlist_are_the_errno_table() {
    let l = lines(
        "crt-py-sys-errlist",
        r#"
    printf("nerr %d\n", *(int *)CALL(fle_imp___sys_nerr));
    { char **t = (char **)CALL(fle_imp___sys_errlist); printf("e2 %s\n", t[2]); printf("e13 %s\n", t[13]); printf("e22 %s\n", t[22]); }
"#,
    );
    assert_eq!(l, vec!["nerr 43", "e2 No such file or directory", "e13 Permission denied", "e22 Invalid argument"]);
}

#[test]
fn doserrno_is_a_zero_word_in_a_stable_place() {
    let l = lines(
        "crt-py-doserrno",
        r#"
    { unsigned long *a = (unsigned long *)CALL(fle_imp___doserrno); unsigned long *b = (unsigned long *)CALL(fle_imp___doserrno);
      printf("doserrno %lu %d\n", *a, a == b); }
"#,
    );
    assert_eq!(l, vec!["doserrno 0 1"]);
}

#[test]
fn umask_returns_the_previous_mask() {
    let l = lines(
        "crt-py-umask",
        r#"
    printf("umask %d\n", (int)CALL(fle_imp__umask, 0x80));
    printf("umask %d\n", (int)CALL(fle_imp__umask, 0));
"#,
    );
    assert_eq!(l, vec!["umask 0", "umask 128"]);
}

#[test]
fn locking_and_kbhit_answer_for_a_descriptor_and_no_key() {
    let l = lines(
        "crt-py-locking",
        r#"
    printf("lock1 %d\n", (int)CALL(fle_imp__locking, 1, 1, 0));
    printf("lock99 %d\n", (int)CALL(fle_imp__locking, 99, 1, 0));
    printf("errno %d\n", *(int *)CALL(fle_imp__errno));
    printf("kbhit %d\n", (int)CALL(fle_imp__kbhit));
"#,
    );
    assert_eq!(l, vec!["lock1 0", "lock99 -1", "errno 9", "kbhit 0"]);
}

#[test]
fn strftime_formats_the_guest_tm() {
    let l = lines(
        "crt-py-strftime",
        r#"
    { int tm[9] = { 9, 5, 13, 27, 10, 126, 5, 330, 0 }; char buf[64]; uint64_t n = CALL(fle_imp_strftime, A(buf), 64, A("%Y-%m-%d %H:%M:%S"), A(tm));
      printf("strftime %llu %s\n", U(n), buf); }
    { int tm[9] = { 9, 5, 13, 27, 10, 126, 5, 330, 0 }; char buf[4]; uint64_t n = CALL(fle_imp_strftime, A(buf), 4, A("%Y-%m-%d"), A(tm));
      printf("small %llu\n", U(n)); }
"#,
    );
    assert_eq!(l, vec!["strftime 19 2026-11-27 13:05:09", "small 0"]);
}

#[test]
fn clock_is_non_negative_and_timezone_follows_the_host() {
    let l = lines(
        "crt-py-clock",
        r#"
    printf("clock %d\n", (int)((int64_t)CALL(fle_imp_clock) >= 0));
    tzset();
    printf("tz %ld %d\n", *(long *)CALL(fle_imp___timezone), *(int *)CALL(fle_imp___daylight) == daylight);
    printf("tz2 %d\n", *(long *)CALL(fle_imp___timezone) == timezone);
"#,
    );
    assert_eq!(l.len(), 3);
    assert_eq!(l[0], "clock 1");
    assert!(l[1].ends_with(" 1"), "{}", l[1]);
    assert_eq!(l[2], "tz2 1");
}

#[test]
fn wputenv_stores_and_an_empty_value_deletes() {
    let l = lines(
        "crt-py-wputenv",
        r#"
    static uint16_t s[] = u"PYTEST_1386=abc";
    static uint16_t n[] = u"PYTEST_1386";
    static uint16_t b[64];
    static uint16_t d[] = u"PYTEST_1386=";
    { uint64_t k; CALL(fle_imp__wputenv, A(s)); k = CALL(fle_imp_GetEnvironmentVariableW, A(n), A(b), 64); printf("put %llu %s\n", U(k), AS(b)); }
    { uint64_t k; CALL(fle_imp__wputenv, A(d)); SETLE(0); k = CALL(fle_imp_GetEnvironmentVariableW, A(n), A(b), 64); printf("gone %llu %u\n", U(k), LE()); }
"#,
    );
    assert_eq!(l, vec!["put 3 abc", "gone 0 203"]);
}

#[test]
fn processor_count_is_the_one_of_getsysteminfo() {
    let l = lines(
        "crt-py-cpus",
        r#"
    printf("cpu %llu\n", U(CALL(fle_imp_GetActiveProcessorCount, 0xffff)));
"#,
    );
    assert_eq!(l, vec!["cpu 1"]);
}

#[test]
fn create_event_a_without_a_name_is_create_event_w() {
    let l = lines(
        "crt-py-eventa",
        r#"
    { uint64_t h = CALL(fle_imp_CreateEventA, 0, 1, 0, 0); printf("event %d\n", h != 0); }
"#,
    );
    assert_eq!(l, vec!["event 1"]);
}

#[test]
fn dup_and_dup2_name_the_same_file_object() {
    // Issue #1386 (the 10th attempt): _dup (MSDN: _dup) returns the lowest free descriptor (3 here) for the stream of descriptor 1; a descriptor that
    // is not open is EBADF (9) and -1; _dup2 (MSDN: _dup2) returns 0, also for the same descriptor twice (nothing changes), and -1 with EBADF for a
    // descriptor that is not open. The writes go to the stream the descriptor names (stdout), so the text is printed in order.
    let l = lines(
        "crt-py-dup",
        r#"
    int d = (int)CALL(fle_imp__dup, 1);
    printf("dup %d\n", d);
    printf("dup_bad %d errno %d\n", (int)CALL(fle_imp__dup, 9), *(int *)CALL(fle_imp__errno));
    printf("write %d\n", (int)CALL(fle_imp__write, d, A("via-dup\n"), 8));
    printf("dup2_same %d\n", (int)CALL(fle_imp__dup2, d, d));
    printf("dup2_bad %d\n", (int)CALL(fle_imp__dup2, 9, 4));
    printf("dup2 %d\n", (int)CALL(fle_imp__dup2, 1, 7));
    printf("write7 %d\n", (int)CALL(fle_imp__write, 7, A("via-7\n"), 6));
"#,
    );
    assert_eq!(l, vec!["dup 3", "dup_bad -1 errno 9", "via-dup", "write 8", "dup2_same 0", "dup2_bad -1", "dup2 0", "via-7", "write7 6"]);
}

#[test]
fn cexit_does_the_cleanup_of_exit_and_returns() {
    // MSDN _cexit: the cleanup of _exit without the termination; the caller continues (this runtime flushes its streams).
    let l = lines(
        "crt-py-cexit",
        r#"
    printf("before\n");
    CALL(fle_imp__cexit, 0);
    printf("after\n");
"#,
    );
    assert_eq!(l, vec!["before", "after"]);
}

/// The imports that no row answers with a value stop the run by name: "fle: <API>: <DLL>!<API>: the import is not modeled".
#[test]
fn unmodelled_imports_stop_by_name() {
    let cases = [
        ("crt-py-stop-wexecv", "fle_imp__wexecv", "_wexecv", "api-ms-win-crt-process-l1-1-0.dll!_wexecv"),
        ("crt-py-stop-getch", "fle_imp__getch", "_getch", "api-ms-win-crt-conio-l1-1-0.dll!_getch"),
        ("crt-py-stop-ord7", "fle_imp_WS2_32_ord7", "#7", "WS2_32.dll!#7"),
    ];
    for (name, f, api, dll) in cases {
        let o = run(name, &format!("    CALL({f});\n    printf(\"returned\\n\");"));
        assert!(!o.ok, "{name}: expected a stop, got stdout {}", o.stdout);
        assert!(!o.stdout.contains("returned"), "{name}: returned instead of stopping");
        let want = format!("fle: {api}: {dll}: the import is not modeled");
        assert!(o.stderr.contains(&want), "{name}: stderr was {}", o.stderr);
    }
}

/// Python's pysleep and its timed lock wait on a waitable timer (CreateWaitableTimerExW, SetWaitableTimerEx, WaitForSingleObjectEx). The due
/// time is on the virtual clock: -10000 is 1 ms (100 ns units) after the time of the call, and a wait moves the clock to the due time.
#[test]
fn waitable_timer_is_signaled_when_its_due_time_comes() {
    let l = lines(
        "crt-py-timer",
        r#"
    { uint64_t h = CALL(fle_imp_CreateWaitableTimerExW, 0, 0, 0, 0x1F0003);
      int64_t due = -10000;
      uint64_t c0 = fle_sys_clock_ticks();
      uint64_t set = CALL(fle_imp_SetWaitableTimerEx, A(h), A(&due), 0, 0, 0, 0, 0);
      uint64_t r = CALL(fle_imp_WaitForSingleObject, A(h), 0xFFFFFFFFu);
      uint64_t r2 = CALL(fle_imp_WaitForSingleObject, A(h), 0);
      printf("set %llu wait %llu again %llu moved %llu\n", U(set), U(r), U(r2), U(fle_sys_clock_ticks() - c0));
    }
"#,
    );
    assert_eq!(l, vec!["set 1 wait 0 again 258 moved 10000"]);
}

#[test]
fn waitable_timer_times_out_when_the_wait_is_shorter_than_its_due_time() {
    let l = lines(
        "crt-py-timer-to",
        r#"
    { uint64_t h = CALL(fle_imp_CreateWaitableTimerExW, 0, 0, 0, 0x1F0003);
      int64_t due = -10000000;
      uint64_t c0 = fle_sys_clock_ticks();
      CALL(fle_imp_SetWaitableTimerEx, A(h), A(&due), 0, 0, 0, 0, 0);
      uint64_t r = CALL(fle_imp_WaitForSingleObject, A(h), 10);
      printf("wait %llu moved %llu state %d\n", U(r), U(fle_sys_clock_ticks() - c0), fle_event_state(h));
    }
"#,
    );
    assert_eq!(l, vec!["wait 258 moved 100000 state 0"]);
}

#[test]
fn cancel_disarms_and_a_manual_timer_stays_signaled() {
    let l = lines(
        "crt-py-timer-cancel",
        r#"
    { uint64_t h = CALL(fle_imp_CreateWaitableTimerExW, 0, 0, 0, 0x1F0003);
      int64_t due = -10000;
      uint64_t c, r, h2, a, b;
      CALL(fle_imp_SetWaitableTimerEx, A(h), A(&due), 0, 0, 0, 0, 0);
      c = CALL(fle_imp_CancelWaitableTimer, A(h));
      r = CALL(fle_imp_WaitForSingleObject, A(h), 0);
      h2 = CALL(fle_imp_CreateWaitableTimerW, 0, 1, 0);
      due = 1;
      CALL(fle_imp_SetWaitableTimer, A(h2), A(&due), 0, 0, 0, 0);
      a = CALL(fle_imp_WaitForSingleObject, A(h2), 0);
      b = CALL(fle_imp_WaitForSingleObject, A(h2), 0);
      printf("cancel %llu wait %llu manual %llu %llu state %d\n", U(c), U(r), U(a), U(b), fle_event_state(h2));
    }
"#,
    );
    assert_eq!(l, vec!["cancel 1 wait 258 manual 0 0 state 1"]);
}

#[test]
fn set_waitable_timer_on_an_event_handle_fails_with_invalid_handle() {
    let l = lines(
        "crt-py-timer-bad",
        r#"
    { uint64_t e = CALL(fle_imp_CreateEventW, 0, 1, 0, 0);
      int64_t due = -10000;
      uint64_t r = CALL(fle_imp_SetWaitableTimer, A(e), A(&due), 0, 0, 0, 0);
      printf("bad %llu %u\n", U(r), LE());
    }
"#,
    );
    assert_eq!(l, vec!["bad 0 6"]);
}

#[test]
fn path_cch_skip_root_answers_as_windows_does() {
    // Issue #1386 (the 16th attempt): os._path_splitroot (Python 3.12, Modules/posixmodule.c) returns ("", path) when PathCchSkipRoot fails and
    // (path, "") when it succeeds with an empty root. The runtime answered S_OK with an empty root for a relative name, so _path_join(dir, member)
    // made the member name the root: the zip walk then stat'ed "encodings\__init__.pyc\Program Files\...\Python" with the drive gone. The rows
    // follow the Windows rules (the root of a drive, a UNC share, a \\?\ prefix, a volume GUID, a \\.\ device; no root is E_INVALIDARG).
    let l = lines(
        "crt-py-pathcch-skiproot",
        r#"
    #define CASE(lit) do { static uint16_t p_[] = lit; uint64_t o = 0; uint64_t h = CALL(fle_imp_PathCchSkipRoot, A(p_), A(&o)); \
        printf("%llx %lld\n", U(h), o ? (long long)((uint16_t *)(uintptr_t)o - p_) : -1LL); } while (0)
    CASE(u"C:\\Program Files\\x");
    CASE(u"C:x");
    CASE(u"C:");
    CASE(u"\\x");
    CASE(u"\\");
    CASE(u"encodings\\__init__.pyc");
    CASE(u"x");
    CASE(u"");
    CASE(u"\\\\server\\share\\x");
    CASE(u"\\\\server\\share");
    CASE(u"\\\\.\\C:\\x");
    CASE(u"\\\\?\\C:\\x");
    CASE(u"\\\\?\\C:x");
    CASE(u"\\\\?\\UNC\\server\\share\\x");
    CASE(u"\\\\?\\foo\\x");
    CASE(u"\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\x");
    CASE(u"C:\\Program Files\\Image-Line\\FL Studio 21\\Shared\\Python\\python312.zip");
"#,
    );
    assert_eq!(
        l,
        vec![
            "0 3",
            "0 2",
            "0 2",
            "0 1",
            "0 1",
            "80070057 -1",
            "80070057 -1",
            "80070057 -1",
            "0 15",
            "0 14",
            "0 7",
            "0 7",
            "0 6",
            "0 21",
            "80070057 -1",
            "0 49",
            "0 3"
        ]
    );
}

#[test]
fn text_mode_fgets_reads_crlf_as_lf_as_the_c_library_does() {
    // Issue #1386 (the 15th attempt): python312._pth (Shared\Python\python312._pth, read with fgets) has CRLF lines, a blank line and a comment.
    // A text-mode stream (_wfopen "r") reads "\r\n" as "\n" (the UCRT's text mode), so the blank line is "\n" and not "\r\n".
    let l = lines(
        "crt-py-pth-fgets",
        r#"
    const char *s = "python312.zip\r\n.\r\n\r\n# Uncomment to run site.main() automatically\r\n#import site\r\n";
    uint64_t h = CALL(fle_imp_CreateFileW, W("C:\\pth-crlf.txt"), 0x40000000u, 0, 0, 2, 0x80, 0);
    uint32_t w = 0;
    CALL(fle_imp_WriteFile, h, A(s), (uint64_t)strlen(s), A(&w), 0);
    CALL(fle_imp_CloseHandle, h);
    uint64_t f = CALL(fle_imp__wfopen, W("C:\\pth-crlf.txt"), W("r"));
    char buf[256];
    while (CALL(fle_imp_fgets, A(buf), 256, f)) esc_show(buf, strlen(buf));
    printf("end\n");
"#,
    );
    assert_eq!(
        l,
        vec![
            "python312.zip<LF>",
            ".<LF>",
            "<LF>",
            "# Uncomment to run site.main() automatically<LF>",
            "#import site<LF>",
            "end"
        ]
    );
}

#[test]
fn text_mode_fread_keeps_the_bom_and_a_bare_cr_and_binary_keeps_every_byte() {
    // Issue #1386 (the 15th attempt): the bytes are a UTF-8 BOM, "x", CRLF, "a", a bare CR, "b". The text mode (no "b") keeps the BOM (the
    // C library does not strip it for a plain "r"), turns CRLF into LF and keeps the bare CR. The binary mode ("rb") keeps all 9 bytes.
    let l = lines(
        "crt-py-text-fread",
        r#"
    const char *s = "\xEF\xBB\xBF" "x\r\na\rb";
    uint64_t h = CALL(fle_imp_CreateFileW, W("C:\\text-bom.txt"), 0x40000000u, 0, 0, 2, 0x80, 0);
    uint32_t w = 0;
    unsigned char b[64];
    uint64_t got, f;
    CALL(fle_imp_WriteFile, h, A(s), (uint64_t)strlen(s), A(&w), 0);
    CALL(fle_imp_CloseHandle, h);
    f = CALL(fle_imp__wfopen, W("C:\\text-bom.txt"), W("r"));
    got = CALL(fle_imp_fread, A(b), 1, 64, f);
    printf("text %llu ", U(got));
    esc_show(b, got);
    CALL(fle_imp_fclose, f);
    f = CALL(fle_imp__wfopen, W("C:\\text-bom.txt"), W("rb"));
    got = CALL(fle_imp_fread, A(b), 1, 64, f);
    printf("binary %llu ", U(got));
    esc_show(b, got);
"#,
    );
    assert_eq!(l, vec!["text 8 <ef><bb><bf>x<LF>a<CR>b", "binary 9 <ef><bb><bf>x<CR><LF>a<CR>b"]);
}

#[test]
fn text_mode_getc_reads_a_crlf_pair_as_one_lf() {
    // Issue #1386 (the 15th attempt): getc in text mode: "\r\n" is one "\n" (10), then the next byte, then EOF (-1).
    let l = lines(
        "crt-py-text-getc",
        r#"
    const char *s = "\r\nZ";
    uint64_t h = CALL(fle_imp_CreateFileW, W("C:\\text-getc.txt"), 0x40000000u, 0, 0, 2, 0x80, 0);
    uint32_t w = 0;
    uint64_t f;
    int c1, c2, c3;
    CALL(fle_imp_WriteFile, h, A(s), (uint64_t)strlen(s), A(&w), 0);
    CALL(fle_imp_CloseHandle, h);
    f = CALL(fle_imp__wfopen, W("C:\\text-getc.txt"), W("r"));
    c1 = (int)CALL(fle_imp_getc, f);
    c2 = (int)CALL(fle_imp_getc, f);
    c3 = (int)CALL(fle_imp_getc, f);
    printf("getc %d %d %d\n", c1, c2, c3);
"#,
    );
    assert_eq!(l, vec!["getc 10 90 -1"]);
}
