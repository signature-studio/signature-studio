/* The VFS family of ss_vfs.c run natively (vfs_family_compliance.rs compiles this file with ss_vfs.c). The guest memory is the host memory (ss_addr is the identity), so the
 * arguments are host pointers. ss_arg(5..) reads the guest stack; the stack here is stk, with R[4] set so that stk[0] is argument 5. The path rules of ss_rt_path_parse
 * are reduced to what the paths of this test need: this is NOT the shipped normalizer (ss-rt-rust path.rs, whose rules its own unit tests check). Each check prints nothing on
 * success; a failure exits 1 and names the check. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_sys.h"
#include "ss_vfs.h"
#include "ss_vmap.h"
#include "ss_realmod.h"
#include "ss_realmod_path.h"
#include "ss_wall_ia2.h"
#include "ss_wall_dlg1.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define ERROR_INVALID_PARAMETER_ 87u
#define ERROR_BAD_LENGTH_ 24u
#define ERROR_INVALID_HANDLE_ 6u
#define ERROR_BAD_NETPATH_ 53u
#define GENERIC_READ_HOST 0x80000000u
#define GENERIC_WRITE_HOST 0x40000000u
#define GENERIC_EXECUTE_HOST 0x20000000u
#define FILE_FLAG_OVERLAPPED_HOST 0x40000000u
#define FILE_FLAG_NO_BUFFERING_HOST 0x20000000u
#define FILE_FLAG_BACKUP_SEMANTICS_HOST 0x02000000u
#define MAXIMUM_ALLOWED_HOST 0x02000000u
#define ERROR_ACCESS_DENIED_ 5u
#define ERROR_INVALID_NAME_ 123u

uint64_t R[16];
static uint64_t stk[4];
static uint32_t last_error;

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_set_last_error(uint32_t code)
{
    last_error = code;
}

void ss_warn_once(const char *api, const char *why)
{
    fprintf(stderr, "fle-warn: %s: %s\n", api ? api : "", why ? why : "");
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

size_t ss_w_len(const uint16_t *s)
{
    size_t n = 0;
    while (s[n]) n++;
    return n;
}

uint16_t *ss_w_read_alloc(const char *api, uint64_t guest, size_t maxlen, size_t *len)
{
    const uint16_t *s = (const uint16_t *)(uintptr_t)guest;
    size_t n = ss_w_len(s);
    uint16_t *out;
    if (n > maxlen) ss_stop(api, "too long");
    out = malloc((n + 1u) * sizeof *out);
    CHECK(out != NULL);
    memcpy(out, s, (n + 1u) * sizeof *out);
    if (len) *len = n;
    return out;
}

void ss_w_write(uint64_t dst, const uint16_t *src, size_t units)
{
    memcpy((void *)(uintptr_t)dst, src, units * sizeof *src);
}

uint16_t *ss_w_from_ascii(const char *s)
{
    size_t n = strlen(s), k;
    uint16_t *w = malloc((n + 1u) * sizeof *w);
    CHECK(w != NULL);
    for (k = 0; k <= n; k++) w[k] = (uint8_t)s[k];
    return w;
}

const uint16_t *ss_env_get(const uint16_t *name)
{
    (void)name;
    ss_stop("ss_env_get", "not used by this test");
    return NULL;
}

static int is_sep16(uint16_t c)
{
    return c == '\\' || c == '/';
}

/* The virtual modules of the table: kernel32.dll (index 0, handle 0x7FF800010000) and ntdll.dll (index 1). */
static const char *const mod_names[] = { "kernel32.dll", "ntdll.dll" };
uint64_t ss_module_count(void)
{
    return sizeof mod_names / sizeof mod_names[0];
}

const char *ss_module_name(uint64_t index)
{
    return index < ss_module_count() ? mod_names[index] : NULL;
}

int32_t ss_rt_is_windows_device(const uint16_t *c, size_t cl)
{
    static const char *const names[] = { "CON", "PRN", "AUX", "NUL" };
    size_t k, i;
    for (k = 0; k < sizeof names / sizeof names[0]; k++) {
        size_t nl = strlen(names[k]);
        if (cl != nl) continue;
        for (i = 0; i < nl && ss_w_fold(c[i]) == ss_w_fold((uint16_t)(unsigned char)names[k][i]); i++) {
        }
        if (i == nl) return 1;
    }
    return 0;
}

/* The rule of ss-rt-rust path.rs parse_path_slices: the verbatim prefix, a UNC path answers 2 (ERROR_BAD_NETPATH), a drive-relative path is relative to cwd. */
int32_t ss_rt_path_parse(const uint16_t *s, size_t len, int32_t wild, const ss_rt_wslice *cwd, size_t cwd_n,
                         ss_rt_wslice *out, size_t out_cap, size_t *out_n, int32_t *out_trail, int32_t *out_wild)
{
    size_t n = 0, i = 0, k;
    int relative;
    *out_n = 0;
    *out_trail = 0;
    *out_wild = 0;
    if (len == 0) return 1;
    if (len >= 4 && is_sep16(s[0]) && is_sep16(s[1]) && (s[2] == '?' || s[2] == '.') && is_sep16(s[3])) {
        if (len >= 6 && s[2] == '?' && s[5] == ':') {
            i = 4;
        } else if (len >= 8 && s[2] == '?' && ss_w_fold(s[4]) == 'u' && ss_w_fold(s[5]) == 'n' && ss_w_fold(s[6]) == 'c' && is_sep16(s[7])) {
            return 2;
        } else {
            return 1;
        }
    } else if (len >= 2 && is_sep16(s[0]) && is_sep16(s[1])) {
        return 2;
    }
    if (len - i >= 2 && s[i + 1] == ':') {
        if (ss_w_fold(s[i]) != 'c') return 1;
        i += 2;
        relative = i >= len || !is_sep16(s[i]);
    } else {
        relative = !(i < len && is_sep16(s[i]));
    }
    if (relative) {
        for (k = 0; k < cwd_n; k++) {
            if (n >= out_cap) return -1;
            out[n++] = cwd[k];
        }
    }
    while (i < len) {
        size_t j = i, cl;
        while (j < len && !is_sep16(s[j])) j++;
        cl = j - i;
        if (cl == 1 && s[i] == '.') {
        } else if (cl == 2 && s[i] == '.' && s[i + 1] == '.') {
            if (n > 0) n--;
        } else if (cl > 0) {
            size_t c;
            if (cl > 255u) return 1;
            for (c = 0; c < cl; c++) {
                uint16_t ch = s[i + c];
                if (ch < 32 || ch == '<' || ch == '>' || ch == '"' || ch == '|' || ch == ':') return 1;
                if (ch == '*' || ch == '?') {
                    if (!wild || j != len) return 1;
                    *out_wild = 1;
                }
            }
            if (ss_rt_is_windows_device(s + i, cl)) return 1;
            if (n >= out_cap) return -1;
            out[n].ptr = s + i;
            out[n].len = cl;
            n++;
        }
        i = j + 1;
    }
    *out_n = n;
    *out_trail = is_sep16(s[len - 1]) ? 1 : 0;
    return 0;
}

int32_t ss_rt_wild_match(const uint16_t *pat, size_t plen, const uint16_t *name, size_t nlen)
{
    (void)pat;
    (void)plen;
    (void)name;
    (void)nlen;
    ss_stop("ss_rt_wild_match", "not used by this test");
    return 0;
}

/* The guest's view of a call: the four register arguments (rcx, rdx, r8, r9) and the result in R[0]. */
static uint64_t call4(void (*fn)(void), uint64_t a1, uint64_t a2, uint64_t a8, uint64_t a9)
{
    R[1] = a1;
    R[2] = a2;
    R[8] = a8;
    R[9] = a9;
    fn();
    return R[0];
}

/* A UTF-16 string of the test as a guest pointer (the buffer is kept; the test is short). */
static uint64_t W(const char *s)
{
    size_t n = strlen(s), k;
    uint16_t *w = malloc((n + 1u) * sizeof *w);
    CHECK(w != NULL);
    for (k = 0; k < n; k++) w[k] = (uint8_t)s[k];
    w[n] = 0;
    return (uint64_t)(uintptr_t)w;
}

static uint64_t outbuf(size_t units)
{
    uint16_t *w = calloc(units, sizeof *w);
    CHECK(w != NULL);
    return (uint64_t)(uintptr_t)w;
}

static int wstr_is(uint64_t p, const char *s)
{
    const uint16_t *w = (const uint16_t *)(uintptr_t)p;
    size_t k, n = strlen(s);
    for (k = 0; k < n; k++)
        if (w[k] != (uint8_t)s[k]) return 0;
    return w[n] == 0;
}

static uint64_t close_handle(uint64_t h)
{
    return call4((void (*)(void))ss_imp_CloseHandle, h, 0, 0, 0);
}

static void seed_file(const char *path, const char *data)
{
    size_t n = strlen(data);
    uint8_t *d = malloc(n ? n : 1);
    uint16_t *w = (uint16_t *)(uintptr_t)W(path);
    CHECK(d != NULL);
    memcpy(d, data, n);
    CHECK(ss_vfs_put_file(w, d, n) == 0);
}

static uint64_t create_file(const char *path, uint32_t access, uint32_t disp, uint32_t flags, uint64_t templ)
{
    stk[0] = disp;
    stk[1] = flags;
    stk[2] = templ;
    R[4] = (uint64_t)(uintptr_t)stk - 0x28u;
    return call4((void (*)(void))ss_imp_CreateFileW, W(path), access, 1, 0);
}

static void check_get_file_information_by_handle_ex(void)
{
    uint64_t h = create_file("C:\\Dir\\data.bin", GENERIC_READ_HOST, 3, 0x80, 0);
    uint64_t buf = outbuf(64);
    uint8_t *b = (uint8_t *)(uintptr_t)buf;
    const void *node = NULL;
    uint32_t attrs;
    uint64_t ct, at, wt, size;
    uint64_t r;
    uint32_t len;

    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(ss_vfs_file_stat("check_get_file_information_by_handle_ex", h, &node, &attrs, &ct, &at, &wt, &size) == 1);

    /* FileBasicInfo (0, 40 bytes): the creation, access and write times, the change time (the write time) and FileAttributes at 32; bytes 36..39 are not written. */
    memset(b, 0xAA, 64);
    last_error = 0;
    CHECK(call4((void (*)(void))ss_vfs_get_file_information_by_handle_ex, h, 0, buf, 40) == 1 && last_error == 0);
    CHECK(*(uint64_t *)(b + 0) == ct && *(uint64_t *)(b + 8) == at && *(uint64_t *)(b + 16) == wt && *(uint64_t *)(b + 24) == wt);
    CHECK(*(uint32_t *)(b + 32) == attrs);
    CHECK(b[36] == 0xAA && b[39] == 0xAA);
    CHECK(call4((void (*)(void))ss_vfs_get_file_information_by_handle_ex, h, 0, 0, 40) == 0);
    CHECK(last_error == ERROR_INVALID_PARAMETER_);

    last_error = 0;
    r = call4((void (*)(void))ss_vfs_get_file_information_by_handle_ex, h, 1, buf, 24);
    CHECK(r == 1);
    CHECK(*(uint64_t *)(b + 0) == 4096u);
    CHECK(*(uint64_t *)(b + 8) == 5u);
    CHECK(*(uint32_t *)(b + 16) == 1u);
    CHECK(b[21] == 0);

    r = call4((void (*)(void))ss_vfs_get_file_information_by_handle_ex, h, 2, buf, 64);
    CHECK(r == 1);
    len = *(uint32_t *)(b + 0);
    CHECK(len == 13u * 2u);
    CHECK(((uint16_t *)(b + 4))[0] == '\\' && ((uint16_t *)(b + 4))[4] == '\\');

    CHECK(call4((void (*)(void))ss_vfs_get_file_information_by_handle_ex, h, 2, buf, 8) == 0);
    CHECK(last_error == 234u);

    /* FileAttributeTagInfo (9, 8 bytes): FileAttributes at 0 and ReparseTag at 4 (0: no reparse point); bytes 8.. are not written. */
    memset(b, 0xAA, 64);
    CHECK(call4((void (*)(void))ss_vfs_get_file_information_by_handle_ex, h, 9, buf, 8) == 1);
    CHECK(*(uint32_t *)(b + 0) == attrs && *(uint32_t *)(b + 4) == 0u);
    CHECK(b[8] == 0xAA && b[15] == 0xAA);

    CHECK(call4((void (*)(void))ss_vfs_get_file_information_by_handle_ex, h, 18, buf, 24) == 1);
    CHECK(*(uint64_t *)(b + 0) == 0x464C5601u);

    CHECK(call4((void (*)(void))ss_vfs_get_file_information_by_handle_ex, h, 0, buf, 10) == 0);
    CHECK(last_error == ERROR_BAD_LENGTH_);

    /* FileStreamInfo (7): one entry, the default stream "::$DATA" of the file's size; a buffer that does not hold the entry: ERROR_MORE_DATA (234). */
    last_error = 0;
    CHECK(call4((void (*)(void))ss_vfs_get_file_information_by_handle_ex, h, 7, buf, 64) == 1 && last_error == 0);
    CHECK(*(uint32_t *)(b + 0) == 0u);
    CHECK(*(uint32_t *)(b + 4) == 14u);
    CHECK(*(uint64_t *)(b + 8) == 5u);
    CHECK(((uint16_t *)(b + 24))[0] == ':' && ((uint16_t *)(b + 24))[6] == 'A');
    last_error = 0;
    CHECK(call4((void (*)(void))ss_vfs_get_file_information_by_handle_ex, h, 7, buf, 30) == 0);
    CHECK(last_error == 234u);

    /* FileCompressionInfo (8): not compressed; FileStorageInfo (16): 512-byte sectors; FileAlignmentInfo (17): byte alignment. */
    memset(b, 0xAA, 64);
    CHECK(call4((void (*)(void))ss_vfs_get_file_information_by_handle_ex, h, 8, buf, 16) == 1);
    CHECK(*(uint64_t *)(b + 0) == 5u && *(uint64_t *)(b + 8) == 0u);
    CHECK(b[16] == 0xAA);
    CHECK(call4((void (*)(void))ss_vfs_get_file_information_by_handle_ex, h, 16, buf, 28) == 1);
    CHECK(*(uint32_t *)(b + 0) == 512u && *(uint32_t *)(b + 12) == 512u);
    CHECK(call4((void (*)(void))ss_vfs_get_file_information_by_handle_ex, h, 17, buf, 4) == 1);
    CHECK(*(uint32_t *)(b + 0) == 0u);

    /* FileRenameInfo (3) is a set-only class, the directory classes (10, 14: a file handle has no entries) and FileRemoteProtocolInfo (13: the volume is local),
     * and the extended classes (19 and up) are answered FALSE with 87, and no stop. */
    last_error = 0;
    CHECK(call4((void (*)(void))ss_vfs_get_file_information_by_handle_ex, h, 3, buf, 64) == 0);
    CHECK(last_error == ERROR_INVALID_PARAMETER_);
    last_error = 0;
    CHECK(call4((void (*)(void))ss_vfs_get_file_information_by_handle_ex, h, 10, buf, 64) == 0);
    CHECK(last_error == ERROR_INVALID_PARAMETER_);
    last_error = 0;
    CHECK(call4((void (*)(void))ss_vfs_get_file_information_by_handle_ex, h, 13, buf, 64) == 0);
    CHECK(last_error == ERROR_INVALID_PARAMETER_);
    last_error = 0;
    CHECK(call4((void (*)(void))ss_vfs_get_file_information_by_handle_ex, h, 19, buf, 64) == 0);
    CHECK(last_error == ERROR_INVALID_PARAMETER_);

    CHECK(close_handle(h) == 1);
    CHECK(call4((void (*)(void))ss_vfs_get_file_information_by_handle_ex, h, 0, buf, 40) == 0);
    CHECK(last_error == ERROR_INVALID_HANDLE_);
}

/* The file id of a node (ss_vfs_file_id) is the one GetFileInformationByHandle (ss_wall_dlg1.c, offset 48, high half at 44) and the FileIdInfo of
 * GetFileInformationByHandleEx (class 18, bytes 8..15) give: stable while the file exists, and another file gets another id. */
static uint64_t file_id_info(uint64_t h, uint64_t buf)
{
    uint64_t id;
    last_error = 0;
    CHECK(call4((void (*)(void))ss_vfs_get_file_information_by_handle_ex, h, 18, buf, 24) == 1 && last_error == 0);
    CHECK(*(uint64_t *)(uintptr_t)buf == 0x464C5601u);
    memcpy(&id, (uint8_t *)(uintptr_t)buf + 8, sizeof id);
    return id;
}

static uint64_t file_id_by_handle(uint64_t h, uint64_t buf)
{
    uint8_t *b = (uint8_t *)(uintptr_t)buf;
    uint32_t id;
    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_GetFileInformationByHandle, h, buf, 0, 0) == 1 && last_error == 0);
    CHECK(*(uint32_t *)(b + 44) == 0u);
    memcpy(&id, b + 48, sizeof id);
    return id;
}

static void check_file_id(void)
{
    uint64_t buf = outbuf(64);
    uint64_t h1, h2, id1, id2;
    const void *node1 = NULL, *node2 = NULL;
    uint32_t attrs;
    uint64_t ct, at, wt, size;

    seed_file("C:\\Dir\\id2.bin", "second");
    h1 = create_file("C:\\Dir\\data.bin", GENERIC_READ_HOST, 3, 0x80, 0);
    h2 = create_file("C:\\Dir\\id2.bin", GENERIC_READ_HOST, 3, 0x80, 0);
    CHECK(h1 != SS_INVALID_HANDLE_VALUE && h2 != SS_INVALID_HANDLE_VALUE);

    id1 = file_id_info(h1, buf);
    CHECK(file_id_info(h1, buf) == id1);
    id2 = file_id_info(h2, buf);
    CHECK(id2 != id1);
    CHECK(file_id_info(h2, buf) == id2);

    CHECK(ss_vfs_file_stat("check_file_id", h1, &node1, &attrs, &ct, &at, &wt, &size) == 1);
    CHECK(ss_vfs_file_stat("check_file_id", h2, &node2, &attrs, &ct, &at, &wt, &size) == 1);
    CHECK(node1 != node2);
    CHECK(ss_vfs_file_id("check_file_id", node1) == id1);
    CHECK(ss_vfs_file_id("check_file_id", node2) == id2);

    CHECK(file_id_by_handle(h1, buf) == id1);
    CHECK(file_id_by_handle(h2, buf) == id2);

    CHECK(close_handle(h1) == 1);
    CHECK(close_handle(h2) == 1);
}

static void check_path_canonicalize(void)
{
    uint64_t out = outbuf(260);
    uint16_t *o = (uint16_t *)(uintptr_t)out;

    CHECK(call4((void (*)(void))ss_imp_PathCanonicalizeW, out, W("C:/Dir//x/../y.txt"), 0, 0) == 1);
    CHECK(wstr_is(out, "C:\\Dir\\y.txt"));

    CHECK(call4((void (*)(void))ss_imp_PathCanonicalizeW, out, W("\\\\?\\C:\\Dir\\data.bin"), 0, 0) == 1);
    CHECK(wstr_is(out, "C:\\Dir\\data.bin"));

    CHECK(call4((void (*)(void))ss_imp_PathCanonicalizeW, out, W("C:name\\..\\other"), 0, 0) == 1);
    CHECK(wstr_is(out, "C:other"));

    CHECK(call4((void (*)(void))ss_imp_PathCanonicalizeW, out, W("\\Dir\\.\\f"), 0, 0) == 1);
    CHECK(wstr_is(out, "\\Dir\\f"));

    last_error = 0;
    o[0] = 0x55;
    CHECK(call4((void (*)(void))ss_imp_PathCanonicalizeW, out, W("\\\\server\\share\\x"), 0, 0) == 0);
    CHECK(last_error == ERROR_BAD_NETPATH_);
    CHECK(o[0] == 0x55);
}

static void check_create_file_flags(void)
{
    uint64_t h;

    /* Values the page does not accept: INVALID_HANDLE_VALUE with 87, and no stop. */
    last_error = 0;
    h = create_file("C:\\Dir\\data.bin", GENERIC_READ_HOST, 9, 0x80, 0);
    CHECK(h == SS_INVALID_HANDLE_VALUE && last_error == ERROR_INVALID_PARAMETER_);

    last_error = 0;
    h = create_file("C:\\Dir\\data.bin", GENERIC_READ_HOST, 3, FILE_FLAG_OVERLAPPED_HOST | 0x80, 0);
    CHECK(h == SS_INVALID_HANDLE_VALUE && last_error == ERROR_INVALID_PARAMETER_);

    /* Standard hints and rights are accepted: GENERIC_EXECUTE, FILE_FLAG_NO_BUFFERING and a template handle. */
    last_error = 0;
    h = create_file("C:\\Dir\\data.bin", GENERIC_EXECUTE_HOST, 3, 0x80, 0);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(close_handle(h) == 1);

    h = create_file("C:\\Dir\\data.bin", GENERIC_READ_HOST, 3, FILE_FLAG_NO_BUFFERING_HOST | 0x80, 0);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(close_handle(h) == 1);

    h = create_file("C:\\Dir\\data.bin", GENERIC_READ_HOST, 3, 0x80, 0x1234);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(close_handle(h) == 1);

    /* MAXIMUM_ALLOWED answers the rights the file grants: a writable file opens, and so does a read-only file (its write and delete rights are not granted,
     * so a write open of the same file still fails with 5). */
    h = create_file("C:\\Dir\\data.bin", MAXIMUM_ALLOWED_HOST, 3, 0x80, 0);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(close_handle(h) == 1);
    h = create_file("C:\\Dir\\ro.bin", GENERIC_WRITE_HOST, 1, 0x1, 0);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(close_handle(h) == 1);
    last_error = 0;
    h = create_file("C:\\Dir\\ro.bin", MAXIMUM_ALLOWED_HOST, 3, 0x80, 0);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(close_handle(h) == 1);
    last_error = 0;
    h = create_file("C:\\Dir\\ro.bin", GENERIC_WRITE_HOST, 3, 0x80, 0);
    CHECK(h == SS_INVALID_HANDLE_VALUE && last_error == 5);
}

static void check_find_and_attributes(void)
{
    /* FindFirstFileExW: a level or a search operation the page does not accept, and a filter, fail with INVALID_HANDLE_VALUE and 87. */
    stk[0] = 0;
    stk[1] = 0;
    R[4] = (uint64_t)(uintptr_t)stk - 0x28u;
    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_FindFirstFileExW, W("C:\\Dir\\*"), 2, outbuf(600), 0) == SS_INVALID_HANDLE_VALUE);
    CHECK(last_error == ERROR_INVALID_PARAMETER_);

    /* SetFileAttributesW: FILE_ATTRIBUTE_DIRECTORY (0x10) is not a value it sets: 0 with 87, and the file is unchanged. */
    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_SetFileAttributesW, W("C:\\Dir\\data.bin"), 0x10, 0, 0) == 0);
    CHECK(last_error == ERROR_INVALID_PARAMETER_);
    CHECK(call4((void (*)(void))ss_imp_SetFileAttributesW, W("C:\\Dir\\data.bin"), 0x80, 0, 0) == 1);

    /* "C:" with no current folder names the volume root, which has no component: none of the three stops (the drive-relative path is accepted; the root
     * is not a pattern (FindFirstFileExW: 123), has no attributes and cannot be moved (5)). */
    stk[0] = 0;
    stk[1] = 0;
    R[4] = (uint64_t)(uintptr_t)stk - 0x28u;
    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_FindFirstFileExW, W("C:"), 0, outbuf(600), 0) == SS_INVALID_HANDLE_VALUE);
    CHECK(last_error == 123);
    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_SetFileAttributesW, W("C:"), 0x80, 0, 0) == 0);
    CHECK(last_error == 5);
    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_MoveFileW, W("C:"), W("C:\\Dir\\moved.bin"), 0, 0) == 0);
    CHECK(last_error == 5);
}

/* The volume root "C:" (no folder current) and a directory are not files: CreateFileW with FILE_FLAG_BACKUP_SEMANTICS (directory handles are not
 * implemented) and CopyFileW as the source or as the destination answer ERROR_ACCESS_DENIED (5) and do not stop. A file's name with a trailing
 * separator answers ERROR_INVALID_NAME (123), new or existing, as the source or as the destination; an existing destination is not changed. */
static void check_root_and_directory_answers(void)
{
    uint64_t h;

    last_error = 0;
    h = create_file("C:", GENERIC_READ_HOST, 3, FILE_FLAG_BACKUP_SEMANTICS_HOST | 0x80, 0);
    CHECK(h == SS_INVALID_HANDLE_VALUE && last_error == ERROR_ACCESS_DENIED_);

    last_error = 0;
    h = create_file("C:\\Dir", GENERIC_READ_HOST, 3, FILE_FLAG_BACKUP_SEMANTICS_HOST | 0x80, 0);
    CHECK(h == SS_INVALID_HANDLE_VALUE && last_error == ERROR_ACCESS_DENIED_);

    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_CopyFileW, W("C:"), W("C:\\Dir\\copy.bin"), 0, 0) == 0);
    CHECK(last_error == ERROR_ACCESS_DENIED_);

    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_CopyFileW, W("C:\\Dir"), W("C:\\Dir\\copy.bin"), 0, 0) == 0);
    CHECK(last_error == ERROR_ACCESS_DENIED_);

    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_CopyFileW, W("C:\\Dir\\data.bin"), W("C:"), 0, 0) == 0);
    CHECK(last_error == ERROR_ACCESS_DENIED_);

    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_CopyFileW, W("C:\\Dir\\data.bin"), W("C:\\Dir"), 0, 0) == 0);
    CHECK(last_error == ERROR_ACCESS_DENIED_);

    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_CopyFileW, W("C:\\Dir\\data.bin"), W("C:\\Dir\\new.bin\\"), 0, 0) == 0);
    CHECK(last_error == ERROR_INVALID_NAME_);

    {
        const uint8_t *bytes = NULL;
        uint64_t before = 0, after = 0;

        CHECK(ss_vfs_peek_file((const uint16_t *)(uintptr_t)W("C:\\Dir\\data.bin"), &bytes, &before) == 1);
        last_error = 0;
        CHECK(call4((void (*)(void))ss_imp_CopyFileW, W("C:\\Dir\\data.bin"), W("C:\\Dir\\data.bin\\"), 0, 0) == 0);
        CHECK(last_error == ERROR_INVALID_NAME_);
        CHECK(ss_vfs_peek_file((const uint16_t *)(uintptr_t)W("C:\\Dir\\data.bin"), &bytes, &after) == 1);
        CHECK(after == before && before == 5);

        last_error = 0;
        CHECK(call4((void (*)(void))ss_imp_CopyFileW, W("C:\\Dir\\data.bin\\"), W("C:\\Dir\\copied.bin"), 0, 0) == 0);
        CHECK(last_error == ERROR_INVALID_NAME_);
        CHECK(ss_vfs_peek_file((const uint16_t *)(uintptr_t)W("C:\\Dir\\copied.bin"), &bytes, &after) == 0);
    }
}

static void check_temp_file_name(void)
{
    uint64_t out = outbuf(300), out2 = outbuf(300);
    uint8_t *d = NULL;
    uint64_t size = 0;
    uint64_t r1, r2;

    /* uUnique 0: the file is created, and the next call names another one (no stop). */
    r1 = call4((void (*)(void))ss_imp_GetTempFileNameW, W("C:\\Dir\\"), W("ILN"), 0, out);
    CHECK(r1 != 0);
    CHECK(ss_vfs_peek_file((const uint16_t *)(uintptr_t)out, (const uint8_t **)&d, &size) == 1);
    CHECK(size == 0);
    r2 = call4((void (*)(void))ss_imp_GetTempFileNameW, W("C:\\Dir\\"), W("ILN"), 0, out2);
    CHECK(r2 != 0 && r2 != r1);
    CHECK(ss_vfs_peek_file((const uint16_t *)(uintptr_t)out2, (const uint8_t **)&d, &size) == 1);

    /* A nonzero uUnique names the file and does not create it. */
    CHECK(call4((void (*)(void))ss_imp_GetTempFileNameW, W("C:\\Dir"), W("ILN"), 0x755f60ca, out) == 0x755f60ca);
    CHECK(wstr_is(out, "C:\\Dir\\ILN60CA.TMP"));
}

/* A fake host store of the streamed user files: 8 files of at most 64 bytes, kept in memory. */
typedef struct {
    int used;
    uint64_t size;
    uint8_t data[64];
} fake_host_file;
static fake_host_file fake_host[8];
static int fake_host_refuse_create;

static int fake_host_create(void *ctx, const uint16_t *path, size_t len)
{
    unsigned i;
    (void)ctx;
    (void)path;
    (void)len;
    if (fake_host_refuse_create) return -1;
    for (i = 0; i < 8; i++) {
        if (!fake_host[i].used) {
            fake_host[i].used = 1;
            fake_host[i].size = 0;
            return (int)i + 1;   /* ss_vfs_host_io: the ID + 1 (0 is a path the store does not back) */
        }
    }
    return -1;
}

static int fake_host_read(void *ctx, unsigned file, uint64_t off, void *dst, size_t n)
{
    (void)ctx;
    if (off > fake_host[file].size || n > fake_host[file].size - off) return 0;
    memcpy(dst, fake_host[file].data + off, n);
    return 1;
}

static int fake_host_write(void *ctx, unsigned file, uint64_t off, const void *src, size_t n, int replace)
{
    (void)ctx;
    if (replace) fake_host[file].size = 0;
    if (off + n > sizeof fake_host[file].data) return 0;
    if (off > fake_host[file].size) memset(fake_host[file].data + fake_host[file].size, 0, off - fake_host[file].size);
    memcpy(fake_host[file].data + off, src, n);
    if (off + n > fake_host[file].size) fake_host[file].size = off + n;
    return 1;
}

static int fake_host_truncate(void *ctx, unsigned file, uint64_t size)
{
    (void)ctx;
    if (size > sizeof fake_host[file].data) return 0;
    fake_host[file].size = size;
    return 1;
}

static int fake_host_close(void *ctx, unsigned file, int commit)
{
    (void)ctx;
    (void)file;
    (void)commit;
    return 1;
}

static const ss_vfs_host_io fake_host_io = {
    .read = fake_host_read,
    .write = fake_host_write,
    .truncate = fake_host_truncate,
    .create = fake_host_create,
    .close = fake_host_close,
};

static uint64_t write_file(uint64_t h, const char *src, uint32_t n)
{
    uint64_t written = outbuf(2);
    stk[0] = 0;
    R[4] = (uint64_t)(uintptr_t)stk - 0x28u;
    return call4((void (*)(void))ss_imp_WriteFile, h, (uint64_t)(uintptr_t)src, n, written);
}

/* Issue #3043 review: a streamed file (host-backed, closed) that holds the next name is not given to a new file. The next call of GetTempFileNameW
 * (uUnique 0) skips that name, and the streamed file keeps its state and its host bytes. */
static void check_temp_file_name_skips_host_file(void)
{
    uint64_t out = outbuf(300), r1, r2, h, size = 0, wt = 0;
    unsigned opens = 0;
    uint8_t got[4] = { 0 };
    char cand[32], want[32];

    r1 = call4((void (*)(void))ss_imp_GetTempFileNameW, W("C:\\Dir\\"), W("HST"), 0, out);
    CHECK(r1 != 0);
    snprintf(cand, sizeof cand, "C:\\Dir\\HST%04X.TMP", (unsigned)((r1 + 1u) & 0xFFFFu));

    ss_vfs_host_set_io(&fake_host_io, NULL);
    h = create_file(cand, GENERIC_WRITE_HOST, 1, 0x80, 0);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(write_file(h, "keep", 4) == 1);
    CHECK(close_handle(h) == 1);
    CHECK(ss_vfs_file_state((const uint16_t *)(uintptr_t)W(cand), &size, &opens, &wt, NULL) == 2);

    r2 = call4((void (*)(void))ss_imp_GetTempFileNameW, W("C:\\Dir\\"), W("HST"), 0, out);
    CHECK(r2 == ((r1 + 2u) & 0xFFFFu));
    snprintf(want, sizeof want, "C:\\Dir\\HST%04X.TMP", (unsigned)r2);
    CHECK(wstr_is(out, want));
    CHECK(ss_vfs_file_state((const uint16_t *)(uintptr_t)out, &size, &opens, &wt, NULL) == 2);
    CHECK(size == 0 && opens == 0);

    CHECK(ss_vfs_file_state((const uint16_t *)(uintptr_t)W(cand), &size, &opens, &wt, NULL) == 2);
    CHECK(size == 4 && opens == 0);
    CHECK(ss_vfs_path_read((const uint16_t *)(uintptr_t)W(cand), 0, got, 4, &size) == 1);
    CHECK(memcmp(got, "keep", 4) == 0);

    snprintf(cand, sizeof cand, "C:\\Dir\\HST%04X.TMP", (unsigned)((r2 % 0xFFFFu) + 1u));
    fake_host_refuse_create = 1;
    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_GetTempFileNameW, W("C:\\Dir\\"), W("HST"), 0, out) == 0);
    CHECK(last_error == 29 && wstr_is(out, want));
    CHECK(ss_vfs_file_state((const uint16_t *)(uintptr_t)W(cand), &size, &opens, &wt, NULL) == 0);
    fake_host_refuse_create = 0;
    ss_vfs_host_set_io(NULL, NULL);
}

/* uUnique 0 resolves its directory as CreateFileW does: "/" separators, ".." segments, a drive-relative and a relative directory name name the directory C:\Dir
 * (the file is created there, and the name is found by its normalized path). A missing directory, or a directory component that is a file, answers ERROR_PATH_NOT_FOUND (3)
 * and creates nothing; a UNC directory answers ERROR_BAD_NETPATH (53). */
static void check_temp_file_name_spellings(void)
{
    uint64_t out = outbuf(300), r;
    uint64_t size = 0, wt = 0;
    unsigned opens = 0;
    char canon[32], sla_as_dir[32];

    r = call4((void (*)(void))ss_imp_GetTempFileNameW, W("C:/Dir/"), W("SLA"), 0, out);
    CHECK(r != 0);
    snprintf(canon, sizeof canon, "C:\\Dir\\SLA%04X.TMP", (unsigned)r);
    CHECK(ss_vfs_file_state((const uint16_t *)(uintptr_t)W(canon), &size, &opens, &wt, NULL) == 1);
    CHECK(size == 0);
    snprintf(sla_as_dir, sizeof sla_as_dir, "C:\\Dir\\SLA%04X.TMP\\", (unsigned)r);

    r = call4((void (*)(void))ss_imp_GetTempFileNameW, W("C:\\Dir\\..\\Dir\\"), W("DOT"), 0, out);
    CHECK(r != 0);
    snprintf(canon, sizeof canon, "C:\\Dir\\DOT%04X.TMP", (unsigned)r);
    CHECK(ss_vfs_file_state((const uint16_t *)(uintptr_t)W(canon), &size, &opens, &wt, NULL) == 1);

    r = call4((void (*)(void))ss_imp_GetTempFileNameW, W("C:Dir"), W("DRV"), 0, out);
    CHECK(r != 0);
    snprintf(canon, sizeof canon, "C:\\Dir\\DRV%04X.TMP", (unsigned)r);
    CHECK(ss_vfs_file_state((const uint16_t *)(uintptr_t)W(canon), &size, &opens, &wt, NULL) == 1);

    r = call4((void (*)(void))ss_imp_GetTempFileNameW, W("Dir"), W("REL"), 0, out);
    CHECK(r != 0);
    snprintf(canon, sizeof canon, "C:\\Dir\\REL%04X.TMP", (unsigned)r);
    CHECK(ss_vfs_file_state((const uint16_t *)(uintptr_t)W(canon), &size, &opens, &wt, NULL) == 1);

    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_GetTempFileNameW, W("C:\\Missing\\"), W("ILN"), 0, out) == 0);
    CHECK(last_error == 3);
    last_error = 0;
    CHECK(create_file("C:\\Missing\\x.bin", GENERIC_READ_HOST, 3, 0x80, 0) == SS_INVALID_HANDLE_VALUE);
    CHECK(last_error == 3);

    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_GetTempFileNameW, W(sla_as_dir), W("ILN"), 0, out) == 0);
    CHECK(last_error == 3);

    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_GetTempFileNameW, W("\\\\server\\share\\"), W("ILN"), 0, out) == 0);
    CHECK(last_error == ERROR_BAD_NETPATH_);
}

/* One real module for the module path checks (ss_realmod.c is not linked): handle FAKE_RM_BASE, named fake.dll by its table entry. The three
 * functions the path of a module may come from are switched by fake_export_name_on and fake_load_path_on. */
#define FAKE_RM_BASE UINT64_C(0x7FF9F0000000)
#define SHARED_DIR "C:\\Program Files\\Image-Line\\FL Studio 21\\Shared\\"
static int fake_export_name_on;
static int fake_load_path_on;

int ss_realmod_find(const char *name)
{
    return name != NULL && strcmp(name, "fake.dll") == 0 ? 0 : -1;
}

int ss_realmod_find_handle(uint64_t h)
{
    return h == FAKE_RM_BASE ? 0 : -1;
}

const char *ss_realmod_name(int idx)
{
    (void)idx;
    return "fake.dll";
}

uint64_t ss_realmod_running_base(void)
{
    return 0;
}

int ss_realmod_program_file(int idx, char *out, unsigned n)
{
    (void)idx;
    (void)out;
    (void)n;
    return -1;
}

int ss_realmod_load_path(int idx, char *out, unsigned n)
{
    (void)idx;
    if (!fake_load_path_on) return -1;
    snprintf(out, n, "%s", SHARED_DIR "Loaded\\fake.dll");
    return 0;
}

int ss_realmod_file_name(const char *api, int idx, char *out, unsigned n)
{
    (void)api;
    (void)idx;
    if (!fake_export_name_on) return 0;
    snprintf(out, n, "%s", "real.dll");
    return 8;
}

uint64_t ss_realmod_program_image_base(const uint16_t *u, size_t n)
{
    (void)u;
    (void)n;
    return 0;
}

static int bytes_is(uint64_t p, const char *s)
{
    return strcmp((const char *)(uintptr_t)p, s) == 0;
}

/* GetModuleFileNameW/A: the executable, the lifted DLL, a registered real module (its export name, else its load path, else its table name),
 * and a handle of no module of this runtime (0 with ERROR_MOD_NOT_FOUND, 126: no stop). */
static void check_module_file_name(void)
{
    uint64_t buf = outbuf(300), abuf = outbuf(300);

    CHECK(call4((void (*)(void))ss_imp_GetModuleFileNameW, 0, buf, 300, 0) == strlen(SS_VIRTUAL_EXE_PATH));
    CHECK(wstr_is(buf, SS_VIRTUAL_EXE_PATH));
    CHECK(call4((void (*)(void))ss_imp_GetModuleFileNameW, 0x400000, buf, 300, 0) == strlen(SS_VIRTUAL_DLL_PATH));
    CHECK(wstr_is(buf, SS_VIRTUAL_DLL_PATH));

    CHECK(call4((void (*)(void))ss_imp_GetModuleFileNameW, FAKE_RM_BASE, buf, 300, 0) == strlen(SHARED_DIR "fake.dll"));
    CHECK(wstr_is(buf, SHARED_DIR "fake.dll"));
    fake_export_name_on = 1;
    fake_load_path_on = 1;
    CHECK(call4((void (*)(void))ss_imp_GetModuleFileNameW, FAKE_RM_BASE, buf, 300, 0) == strlen(SHARED_DIR "real.dll"));
    CHECK(wstr_is(buf, SHARED_DIR "real.dll"));
    fake_export_name_on = 0;
    CHECK(call4((void (*)(void))ss_imp_GetModuleFileNameW, FAKE_RM_BASE, buf, 300, 0) == strlen(SHARED_DIR "Loaded\\fake.dll"));
    CHECK(wstr_is(buf, SHARED_DIR "Loaded\\fake.dll"));
    fake_load_path_on = 0;

    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_GetModuleFileNameW, 0x1234, buf, 300, 0) == 0);
    CHECK(last_error == 126u);

    /* a virtual module (the table of ss_modules.c, handle SS_MODULE_HANDLE_BASE + STEP * (index + 1)) is its name in the system folder */
    CHECK(call4((void (*)(void))ss_imp_GetModuleFileNameW, 0x7FF800010000, buf, 300, 0) == strlen("C:\\Windows\\System32\\kernel32.dll"));
    CHECK(wstr_is(buf, "C:\\Windows\\System32\\kernel32.dll"));
    CHECK(call4((void (*)(void))ss_imp_GetModuleFileNameA, 0x7FF800020000, abuf, 300, 0) == strlen("C:\\Windows\\System32\\ntdll.dll"));
    CHECK(bytes_is(abuf, "C:\\Windows\\System32\\ntdll.dll"));
    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_GetModuleFileNameW, 0x7FF800030000, buf, 300, 0) == 0);   /* index 2 is past the table */
    CHECK(last_error == 126u);

    CHECK(call4((void (*)(void))ss_imp_GetModuleFileNameA, FAKE_RM_BASE, abuf, 300, 0) == strlen(SHARED_DIR "fake.dll"));
    CHECK(bytes_is(abuf, SHARED_DIR "fake.dll"));
    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_GetModuleFileNameA, 0x1234, abuf, 300, 0) == 0);
    CHECK(last_error == 126u);
}

/* The UNC paths answer ERROR_BAD_NETPATH (53) and the verbatim UNC path too (no stop); a drive-relative path ("C:name") is relative to the current folder. */
static void check_unc_and_drive_relative(void)
{
    uint64_t out = outbuf(260), h;

    last_error = 0;
    h = create_file("\\\\server\\share\\x", GENERIC_READ_HOST, 3, 0x80, 0);
    CHECK(h == SS_INVALID_HANDLE_VALUE && last_error == ERROR_BAD_NETPATH_);
    last_error = 0;
    h = create_file("\\\\?\\UNC\\server\\share\\x", GENERIC_READ_HOST, 3, 0x80, 0);
    CHECK(h == SS_INVALID_HANDLE_VALUE && last_error == ERROR_BAD_NETPATH_);

    h = create_file("C:Dir\\data.bin", GENERIC_READ_HOST, 3, 0x80, 0);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(close_handle(h) == 1);
    h = create_file("\\\\?\\C:\\Dir\\data.bin", GENERIC_READ_HOST, 3, 0x80, 0);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(close_handle(h) == 1);

    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_PathCanonicalizeW, out, W("\\\\?\\UNC\\server\\share"), 0, 0) == 0);
    CHECK(last_error == ERROR_BAD_NETPATH_);
    CHECK(call4((void (*)(void))ss_imp_PathCanonicalizeW, out, W("\\\\?\\C:\\Dir\\..\\Dir\\data.bin"), 0, 0) == 1);
    CHECK(wstr_is(out, "C:\\Dir\\data.bin"));
}

/* ss_realmod_path_index (ss_realmod_path.h, the rule of ss_realmod_find_path): the suffix of a table entry is matched by its last components, ASCII case
 * folded; "/", "..", the verbatim prefix and a drive-relative path are normalized, a non-ASCII unit above the suffix does not stop the match. A path the
 * normalizer does not accept (a drive other than C, a UNC path) matches no entry, and so does a longer name. */
static const ss_realmod_path_entry rm_table[] = { { "shared\\fake.dll", "fake.dll" } };

static int rm_index(const char *p)
{
    size_t n = strlen(p), k;
    uint16_t *u = malloc((n + 1u) * sizeof *u);
    int r;
    CHECK(u != NULL);
    for (k = 0; k < n; k++) u[k] = (uint8_t)p[k];
    r = ss_realmod_path_index(u, n, rm_table, 1);
    free(u);
    return r;
}

static void check_realmod_path_match(void)
{
    static const uint16_t jp_path[] = { 'C', ':', '\\', 'U', 's', 'e', 'r', 's', '\\', 0x97F3, '\\', 'S', 'h', 'a', 'r', 'e', 'd', '\\', 'f', 'a', 'k', 'e', '.', 'd', 'l', 'l' };

    CHECK(rm_index(SHARED_DIR "fake.dll") == 0);
    CHECK(rm_index("C:/Program Files/Image-Line/FL Studio 21/SHARED/fake.dll") == 0);
    CHECK(rm_index("C:\\Program Files\\..\\Program Files\\Shared\\\\fake.dll") == 0);
    CHECK(rm_index("\\\\?\\C:\\Program Files\\Shared\\fake.dll") == 0);
    CHECK(rm_index("C:Shared\\fake.dll") == 0);
    CHECK(ss_realmod_path_index(jp_path, sizeof jp_path / sizeof jp_path[0], rm_table, 1) == 0);
    CHECK(rm_index("C:\\Shared\\fake.dll.bak") == -1);
    CHECK(rm_index("C:\\Other\\fake.dll") == -1);
    CHECK(rm_index("C:\\Xshared\\fake.dll") == -1);
    CHECK(rm_index("D:\\Program Files\\Shared\\fake.dll") == -1);
    CHECK(rm_index("D:\\Program Files\\Other\\fake.dll") == -1);
    CHECK(rm_index("\\\\server\\Shared\\fake.dll") == -1);
    CHECK(rm_index("\\\\?\\UNC\\server\\Shared\\fake.dll") == -1);
    CHECK(rm_index("\\\\server\\Xshared\\fake.dll") == -1);
    CHECK(rm_index("\\\\server\\Shared\\fake.dll.bak") == -1);
    CHECK(rm_index("D:Shared\\fake.dll") == -1);
    CHECK(rm_index("C:\\Program Files\\Shared\\fake.dll\\") == -1);
    CHECK(rm_index("D:\\Program Files\\Shared\\fake.dll\\") == -1);
}

/* A VST3 module in its bundle (VST3\<Bundle>.vst3\Contents\x86_64-win\...): the path made with "/" and ".." canonicalizes to the volume's path, and the file opens. */
static void check_vst3_bundle_path(void)
{
    static const char dir[] = "C:\\Program Files\\Common Files\\VST3\\Bundle.vst3\\Contents\\x86_64-win";
    static const char file[] = "C:\\Program Files\\Common Files\\VST3\\Bundle.vst3\\Contents\\x86_64-win\\Bundle.vst3";
    uint64_t out = outbuf(260), h;

    CHECK(ss_vfs_make_dirs((const uint16_t *)(uintptr_t)W(dir)) == 0);
    seed_file(file, "MZ");
    CHECK(call4((void (*)(void))ss_imp_PathCanonicalizeW, out,
                W("C:/Program Files/Common Files/VST3/Bundle.vst3/Contents/../Contents/x86_64-win/Bundle.vst3"), 0, 0) == 1);
    CHECK(wstr_is(out, file));
    h = create_file(file, GENERIC_READ_HOST, 3, 0x80, 0);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(close_handle(h) == 1);
}

static uint64_t profile_string(const char *app, const char *key, const char *file, uint64_t out, uint32_t nsize)
{
    stk[0] = nsize;
    stk[1] = W(file);
    R[4] = (uint64_t)(uintptr_t)stk - 0x28u;
    return call4((void (*)(void))ss_imp_GetPrivateProfileStringW, W(app), key ? W(key) : 0, 0, out);
}

static void seed_bytes(const char *path, const uint8_t *d, size_t n)
{
    uint8_t *c = malloc(n ? n : 1);
    CHECK(c != NULL);
    memcpy(c, d, n);
    CHECK(ss_vfs_put_file((const uint16_t *)(uintptr_t)W(path), c, n) == 0);
}

static int units_are(uint64_t p, const uint16_t *u, size_t n)
{
    const uint16_t *w = (const uint16_t *)(uintptr_t)p;
    size_t k;
    for (k = 0; k < n; k++)
        if (w[k] != u[k]) return 0;
    return w[n] == 0;
}

/* GetPrivateProfileStringW reads the file's text as CP1252 (no byte-order mark), UTF-8 (a byte-order mark) and UTF-16 (a byte-order mark), and a file of
 * more than 1 MiB is read whole. */
static void check_ini_read(void)
{
    static const uint8_t cp[] = "[App]\r\nName=Caf\xE9\r\n";
    static const uint8_t u8[] = "\xEF\xBB\xBF[App]\nName=\xE6\x97\xA5\xE6\x9C\xAC\n";
    static const uint8_t u16[] = { 0xFF, 0xFE, '[', 0, 'A', 0, 'p', 0, 'p', 0, ']', 0, '\n', 0, 'N', 0, 'a', 0, 'm', 0, 'e', 0, '=', 0, 'A', 0, 'b', 0, '\n', 0 };
    static const uint16_t cp_val[] = { 'C', 'a', 'f', 0xE9 }, u8_val[] = { 0x65E5, 0x672C }, u16_val[] = { 'A', 'b' };
    uint64_t buf = outbuf(64);
    uint8_t *big;
    size_t n = (size_t)5 << 19;

    seed_bytes("C:\\Dir\\cp.ini", cp, sizeof cp - 1);
    CHECK(profile_string("App", "Name", "C:\\Dir\\cp.ini", buf, 64) == 4);
    CHECK(units_are(buf, cp_val, 4));

    seed_bytes("C:\\Dir\\u8.ini", u8, sizeof u8 - 1);
    CHECK(profile_string("App", "Name", "C:\\Dir\\u8.ini", buf, 64) == 2);
    CHECK(units_are(buf, u8_val, 2));

    seed_bytes("C:\\Dir\\u16.ini", u16, sizeof u16);
    CHECK(profile_string("App", "Name", "C:\\Dir\\u16.ini", buf, 64) == 2);
    CHECK(units_are(buf, u16_val, 2));

    /* 2.5 MiB: the key is in the first line, and the rest of the file is blank lines */
    big = malloc(n);
    CHECK(big != NULL);
    memset(big, '\n', n);
    memcpy(big, "[App]\nName=Big\n", 15);
    seed_bytes("C:\\Dir\\big.ini", big, n);
    free(big);
    {
        static const uint16_t big_val[] = { 'B', 'i', 'g' };
        CHECK(profile_string("App", "Name", "C:\\Dir\\big.ini", buf, 64) == 3);
        CHECK(units_are(buf, big_val, 3));
    }
}

/* WritePrivateProfileStringW keeps a CP1252 file in CP1252 (the new value's é is the byte 0xE9) and a UTF-8 file in UTF-8 with its byte-order mark. */
static void check_ini_write(void)
{
    static const uint8_t cp[] = "[App]\r\nName=Caf\xE9\r\nOther=1\r\n";
    static const uint8_t cp_after[] = "[App]\r\nName=Caf\xE9\r\nOther=1\r\nTitle=\xE9t\xE9\r\n";
    static const uint16_t title_val[] = { 0xE9, 't', 0xE9 };
    static const uint8_t u8[] = "\xEF\xBB\xBF[App]\nName=x\n";
    static const uint16_t kanji[] = { 0x65E5 }, kanji_z[] = { 0x65E5, 0 };
    uint64_t buf = outbuf(64);
    const uint8_t *d = NULL;
    uint64_t size = 0;

    seed_bytes("C:\\Dir\\w.ini", cp, sizeof cp - 1);
    CHECK(call4((void (*)(void))ss_imp_WritePrivateProfileStringW, W("App"), W("Title"), W("\xE9t\xE9"), W("C:\\Dir\\w.ini")) == 1);
    CHECK(profile_string("App", "Title", "C:\\Dir\\w.ini", buf, 64) == 3);
    CHECK(units_are(buf, title_val, 3));
    CHECK(ss_vfs_peek_file((const uint16_t *)(uintptr_t)W("C:\\Dir\\w.ini"), &d, &size) == 1);
    CHECK(size == sizeof cp_after - 1 && memcmp(d, cp_after, size) == 0);

    seed_bytes("C:\\Dir\\w8.ini", u8, sizeof u8 - 1);
    CHECK(call4((void (*)(void))ss_imp_WritePrivateProfileStringW, W("App"), W("Name"), (uint64_t)(uintptr_t)kanji_z, W("C:\\Dir\\w8.ini")) == 1);
    CHECK(profile_string("App", "Name", "C:\\Dir\\w8.ini", buf, 64) == 1);
    CHECK(units_are(buf, kanji, 1));
    CHECK(ss_vfs_peek_file((const uint16_t *)(uintptr_t)W("C:\\Dir\\w8.ini"), &d, &size) == 1);
    CHECK(size >= 3 && d[0] == 0xEF && d[1] == 0xBB && d[2] == 0xBF);
}

/* GetPrivateProfileIntA reads its names as CP1252 too: a missing key answers the default. */
static void check_ini_int(void)
{
    static const uint8_t ia[] = "[Lame]\r\nDebug=42\r\n";

    seed_bytes("C:\\Dir\\ia.ini", ia, sizeof ia - 1);
    CHECK(call4((void (*)(void))ss_imp_GetPrivateProfileIntA, (uint64_t)(uintptr_t)"Lame", (uint64_t)(uintptr_t)"Debug", 7,
                (uint64_t)(uintptr_t)"C:\\Dir\\ia.ini") == 42);
    CHECK(call4((void (*)(void))ss_imp_GetPrivateProfileIntA, (uint64_t)(uintptr_t)"Lame", (uint64_t)(uintptr_t)"Missing", 7,
                (uint64_t)(uintptr_t)"C:\\Dir\\ia.ini") == 7);
}

/* ss_vmap.c is linked for CreateFileMappingW and MapViewOfFile. This test makes no VirtualAlloc region, so no address is in one. */
int ss_sys_region_at(uint64_t addr, ss_sys_region_view *out)
{
    (void)addr;
    (void)out;
    return 0;
}

void ss_sys_set_protection(uint64_t from, uint64_t to, uint32_t win_prot)
{
    (void)from;
    (void)to;
    (void)win_prot;
    ss_stop("VirtualProtect", "not used by this test");
}

#define LAZY_BIG_BYTES ((UINT64_C(256) << 20) + 1)   /* one byte over the resident limit (ss_vfs.c MAX_RESIDENT_BYTES) */

static uint8_t lazy_big_byte(uint64_t off)
{
    return (uint8_t)(off * 31u + (off >> 20) * 7u + 5u);
}

static int lazy_big_read(void *ctx, unsigned stream, uint64_t off, void *dst, size_t n)
{
    uint8_t *d = dst;
    size_t k;
    (void)ctx;
    if (stream != 0) return 0;
    for (k = 0; k < n; k++) d[k] = lazy_big_byte(off + k);
    return 1;
}

/* the records of the user's files (ss_vfs.c kept_file, Issue #1385): the harness counts the puts and keeps the last one's bytes */
static unsigned kept_puts;
static const uint8_t *kept_data;
static uint64_t kept_size;

void ss_kept_file_put(const uint16_t *w, size_t n, const uint8_t *data, uint64_t size)
{
    (void)w;
    (void)n;
    kept_puts++;
    kept_data = data;
    kept_size = size;
}

void ss_kept_file_del(const uint16_t *w, size_t n)
{
    (void)w;
    (void)n;
}

static void check_temp_file_name_keeps_empty_profile_file(void)
{
    uint64_t out = outbuf(300);
    unsigned puts0 = kept_puts;

    CHECK(ss_vfs_make_dirs((const uint16_t *)(uintptr_t)W("C:\\Users\\user")) == 0);
    CHECK(call4((void (*)(void))ss_imp_GetTempFileNameW, W("C:\\Users\\user"), W("TMP"), 0, out) != 0);
    CHECK(kept_puts == puts0 + 1 && kept_size == 0);
}

/* Issue #3043: a lazy file over the 256 MiB resident limit is put on the volume without a copy (its bytes are read when the guest reads them). It opens, its bytes are read
 * through ss_vfs_file_read_at, and CreateFileMappingW and MapViewOfFile map it and read its first and last bytes; none of these stops. A write, a SetEndOfFile and a peek
 * answer the limit (ERROR_DISK_FULL 112, -4 and 0) and leave the file lazy. */
static void check_lazy_file_over_resident_limit(void)
{
    static const char path[] = "C:\\Lazy\\big.bin";
    const uint64_t size = LAZY_BIG_BYTES;
    const uint8_t *data = (const uint8_t *)(uintptr_t)1;
    const uint8_t *view_bytes;
    uint8_t got[16];
    uint64_t fsize = 0, h, map, view, k;
    unsigned rd = 0, wr = 0;
    uint32_t err = 0;

    ss_vfs_lazy_set_reader(lazy_big_read, NULL);
    CHECK(ss_vfs_lazy_add_stream(size) == 0);
    CHECK(ss_vfs_put_lazy_file((const uint16_t *)(uintptr_t)W(path), 0, 0, size, 0x20, 0) == 0);

    h = create_file(path, GENERIC_READ_HOST, 3, 0x80, 0);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(ss_vfs_file_info("CheckLazyBig", h, &data, &fsize, &rd, &wr) == 2);
    CHECK(data == NULL && fsize == size && rd == 1 && wr == 0);
    CHECK(ss_vfs_file_read_at("CheckLazyBig", h, 0, got, sizeof got) == 1);
    for (k = 0; k < sizeof got; k++) CHECK(got[k] == lazy_big_byte(k));
    CHECK(ss_vfs_file_read_at("CheckLazyBig", h, size - sizeof got, got, sizeof got) == 1);
    for (k = 0; k < sizeof got; k++) CHECK(got[k] == lazy_big_byte(size - sizeof got + k));
    CHECK(ss_vfs_file_read_at("CheckLazyBig", h, size, got, 1) == 0);

    stk[0] = 0;
    stk[1] = 0;
    R[4] = (uint64_t)(uintptr_t)stk - 0x28u;
    map = call4((void (*)(void))ss_imp_CreateFileMappingW, h, 0, 0x02 /* PAGE_READONLY */, 0);
    CHECK(map != 0 && map != SS_INVALID_HANDLE_VALUE);

    stk[0] = 0;
    R[4] = (uint64_t)(uintptr_t)stk - 0x28u;
    view = call4((void (*)(void))ss_imp_MapViewOfFile, map, 0x4 /* FILE_MAP_READ */, 0, 0);
    CHECK(view != 0);
    view_bytes = (const uint8_t *)(uintptr_t)view;
    CHECK(view_bytes[0] == lazy_big_byte(0));
    CHECK(view_bytes[(UINT64_C(256) << 20)] == lazy_big_byte(UINT64_C(256) << 20));
    CHECK(view_bytes[size - 1] == lazy_big_byte(size - 1));
    CHECK(call4((void (*)(void))ss_imp_UnmapViewOfFile, view, 0, 0, 0) == 1);
    CHECK(close_handle(map) == 1);
    CHECK(close_handle(h) == 1);

    CHECK(ss_vfs_peek_file((const uint16_t *)(uintptr_t)W(path), &data, &fsize) == 0);

    h = create_file(path, GENERIC_READ_HOST | GENERIC_WRITE_HOST, 3, 0x80, 0);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(ss_vfs_crt_seek(h, (int64_t)(UINT64_C(256) << 20) + 1, 0) == (int64_t)(UINT64_C(256) << 20) + 1);
    CHECK(ss_vfs_crt_write(h, got, 1, &err) == (size_t)-1 && err == 112);
    last_error = 0;
    CHECK(write_file(h, "x", 1) == 0 && last_error == 112);
    CHECK(ss_vfs_crt_seek(h, 0, 0) == 0);
    last_error = 0;
    CHECK(write_file(h, "x", 1) == 0 && last_error == 112);
    CHECK(ss_vfs_file_set_end("CheckLazyBig", h) == -4);
    CHECK(ss_vfs_crt_seek(h, 1024, 0) == 1024);
    CHECK(ss_vfs_file_set_end("CheckLazyBig", h) == -4);
    CHECK(close_handle(h) == 1);

    h = create_file(path, GENERIC_READ_HOST, 3, 0x80, 0);
    CHECK(ss_vfs_file_info("CheckLazyBig", h, &data, &fsize, &rd, &wr) == 2);
    CHECK(data == NULL && fsize == size);
    CHECK(close_handle(h) == 1);
}

/* Issue #3043 (review): a lazy file over the resident limit has no record under the user's profile (kept_file cannot copy its bytes into one), so a copy or a move that
 * would put it there answers ERROR_DISK_FULL (112) and changes nothing, a tree that holds one is refused the same way, and a lazy file under the limit is copied
 * there and its record holds its bytes. */
static void check_lazy_file_into_user_profile(void)
{
    const uint64_t size = LAZY_BIG_BYTES;
    unsigned puts0;
    uint64_t h, k;

    CHECK(ss_vfs_make_dirs((const uint16_t *)(uintptr_t)W("C:\\Users\\user")) == 0);
    CHECK(ss_vfs_put_lazy_file((const uint16_t *)(uintptr_t)W("C:\\Lazy\\big2.bin"), 0, 0, size, 0x20, 0) == 0);
    CHECK(ss_vfs_put_lazy_file((const uint16_t *)(uintptr_t)W("C:\\Lazy\\Tree\\big3.bin"), 0, 0, size, 0x20, 0) == 0);
    CHECK(ss_vfs_put_lazy_file((const uint16_t *)(uintptr_t)W("C:\\Lazy\\small.bin"), 0, 0, 16, 0x20, 0) == 0);
    puts0 = kept_puts;

    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_CopyFileW, W("C:\\Lazy\\big2.bin"), W("C:\\Users\\user\\big.bin"), 0, 0) == 0);
    CHECK(last_error == 112);
    h = create_file("C:\\Users\\user\\big.bin", GENERIC_READ_HOST, 3, 0x80, 0);
    CHECK(h == SS_INVALID_HANDLE_VALUE && last_error == 2);
    h = create_file("C:\\Lazy\\big2.bin", GENERIC_READ_HOST, 3, 0x80, 0);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(close_handle(h) == 1);

    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_MoveFileW, W("C:\\Lazy\\big2.bin"), W("C:\\Users\\user\\moved.bin"), 0, 0) == 0);
    CHECK(last_error == 112);
    h = create_file("C:\\Lazy\\big2.bin", GENERIC_READ_HOST, 3, 0x80, 0);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(close_handle(h) == 1);

    last_error = 0;
    CHECK(call4((void (*)(void))ss_imp_MoveFileW, W("C:\\Lazy\\Tree"), W("C:\\Users\\user\\Tree"), 0, 0) == 0);
    CHECK(last_error == 112);
    h = create_file("C:\\Lazy\\Tree\\big3.bin", GENERIC_READ_HOST, 3, 0x80, 0);
    CHECK(h != SS_INVALID_HANDLE_VALUE);
    CHECK(close_handle(h) == 1);
    CHECK(kept_puts == puts0);

    CHECK(call4((void (*)(void))ss_imp_CopyFileW, W("C:\\Lazy\\small.bin"), W("C:\\Users\\user\\small.bin"), 0, 0) == 1);
    CHECK(kept_puts == puts0 + 1 && kept_size == 16);
    for (k = 0; k < 16; k++) CHECK(kept_data[k] == lazy_big_byte(k));
}

int main(void)
{
    CHECK(ss_vfs_make_dirs((const uint16_t *)(uintptr_t)W("C:\\Dir")) == 0);
    seed_file("C:\\Dir\\data.bin", "hello");

    check_get_file_information_by_handle_ex();
    check_file_id();
    check_path_canonicalize();
    check_create_file_flags();
    check_find_and_attributes();
    check_root_and_directory_answers();
    check_temp_file_name();
    check_module_file_name();
    check_unc_and_drive_relative();
    check_realmod_path_match();
    check_vst3_bundle_path();
    check_ini_read();
    check_ini_write();
    check_ini_int();
    check_temp_file_name_skips_host_file();
    check_temp_file_name_spellings();
    check_temp_file_name_keeps_empty_profile_file();
    check_lazy_file_over_resident_limit();
    check_lazy_file_into_user_profile();
    printf("ok\n");
    return 0;
}
