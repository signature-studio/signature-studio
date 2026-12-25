/* The watch list of the file dialogs (ss_filedlg.c: saved_track, ss_filedlg_saved_poll), run natively by app/test/unit/saved-targets.test.ts. ss_filedlg.c is included, so browser_picker runs as Show runs it:
 * the page's answer comes from ss_filedlg_host_pick (a file the page chose is registered on the volume by its OPFS metadata only). The volume is the double below, with the contract of ss_vfs.h (ss_vfs.c needs
 * the Rust path parser, which a native test does not link). The stubs stop by name where this test does not reach. */
#include "ss_filedlg.c"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define PROJECT "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Projects\\Song.flp"
#define SAMPLE "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Data\\Sample.wav"
#define EXPORT "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Projects\\Export.flp"
#define NEWPROJECT "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Projects\\New.flp"

uint64_t R[16];
static char *next_answer;

void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "UNEXPECTED ss_stop(%s): %s\n", api ? api : "", why ? why : "");
    abort();
}

void ss_warn(const char *api, uint64_t value)
{
    (void)api;
    (void)value;
}

void ss_warn_once(const char *api, const char *why)
{
    (void)api;
    (void)why;
}

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9)
{
    (void)va;
    (void)rcx;
    (void)rdx;
    (void)r8;
    (void)r9;
    ss_stop("ss_call_guest", "not used by this test");
    return 0;
}

void ss_imp_CoTaskMemAlloc(void)
{
    ss_stop("CoTaskMemAlloc", "not used by this test");
}

void ss_imp_GetFileAttributesW(void)
{
    ss_stop("GetFileAttributesW", "not used by this test");
}

/* the volume double: a file by its UTF-16 path (case-insensitive), with its size and its last-write time; a registration or a write moves the time on, as ss_vfs_put_host_file and a finished write do */
#define VOL_MAX 8
static struct { uint16_t *path; uint64_t size, wt; } vol[VOL_MAX];
static unsigned nvol;
static uint64_t vol_clock;

int ss_vfs_make_dirs(const uint16_t *wdir)
{
    (void)wdir;
    return 0;
}

static unsigned vol_find(const uint16_t *wpath)
{
    unsigned i;

    for (i = 0; i < nvol && ss_w_icmp(vol[i].path, ss_w_len(vol[i].path), wpath, ss_w_len(wpath)) != 0; i++) {}
    return i;
}

int ss_vfs_put_host_file(const uint16_t *wpath, unsigned file, uint64_t size, uint32_t attrs, uint64_t filetime)
{
    unsigned i = vol_find(wpath);

    (void)file;
    (void)attrs;
    (void)filetime;
    if (i == nvol) {
        CHECK(nvol < VOL_MAX);
        vol[i].path = wdup(wpath, ss_w_len(wpath));
        nvol++;
    }
    vol[i].size = size;
    vol[i].wt = ++vol_clock * UINT64_C(10000000);
    return 0;
}

int ss_vfs_file_state(const uint16_t *wpath, uint64_t *size, unsigned *opens, uint64_t *wt, const uint8_t **data)
{
    unsigned i = vol_find(wpath);

    if (i == nvol) return 0;
    *size = vol[i].size;
    *opens = 0;
    *wt = vol[i].wt;
    if (data != NULL) *data = NULL;
    return 2;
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
    (void)guest;
    (void)maxlen;
    (void)len;
    ss_stop(api, "not used by this test");
    return NULL;
}

void ss_w_write(uint64_t dst, const uint16_t *src, size_t units)
{
    (void)dst;
    (void)src;
    (void)units;
    ss_stop("ss_w_write", "not used by this test");
}

uint16_t *ss_w_from_ascii(const char *s)
{
    (void)s;
    ss_stop("ss_w_from_ascii", "not used by this test");
    return NULL;
}

/* the page's answer to the next dialog: the host returns it (browser_picker frees it) */
const char *ss_filedlg_host_pick(const char *request_json)
{
    (void)request_json;
    return next_answer;
}

/* the person picks `path` with the dialog (role R: a file the volume takes, of `size` bytes; role S: a Save target) */
static int pick(char role, const char *path, unsigned wire_id, unsigned long long size)
{
    ss_filedlg_request rq;
    uint16_t **paths = NULL;
    unsigned n = 0;
    char line[1024];
    int ok;

    snprintf(line, sizeof line, "OK\n%c\t%u\t%llu\t0\t%s\n", role, wire_id, size, path);
    next_answer = strdup(line);
    memset(&rq, 0, sizeof rq);
    ok = browser_picker(&rq, &paths, &n);
    return ok && n == 1;
}

/* the engine writes the file: the volume has the new size (a write that has finished, no handle open) */
static void engine_writes(const char *path, const char *bytes)
{
    uint16_t *w = wdup_utf8(path);

    CHECK(ss_vfs_put_host_file(w, 1, strlen(bytes), 0x20, 0) == 0);
    free(w);
}

/* the poll's line for a finished write: NULL when none; the size must be `size` and the path must end with `tail` */
static int listed(const char *tail, unsigned long long size)
{
    const char *line = ss_filedlg_saved_poll();
    char want[64];

    if (line == NULL) return 0;
    snprintf(want, sizeof want, "%llu\t", size);
    return strncmp(line, want, strlen(want)) == 0 && strlen(line) >= strlen(tail) && strcmp(line + strlen(line) - strlen(tail), tail) == 0;
}

static void test_opening_lists_nothing(void)
{
    int i;

    CHECK(pick('R', PROJECT, 1, strlen("project as it was saved")));
    for (i = 0; i < 4; i++) CHECK(ss_filedlg_saved_poll() == NULL);
}

static void test_direct_save_is_listed_after_it_has_finished(void)
{
    const char *bytes = "project saved with Ctrl+S";
    unsigned long long size = strlen(bytes);

    engine_writes(PROJECT, bytes);
    CHECK(ss_filedlg_saved_poll() == NULL);   /* the first poll sees the new state: not yet a finished write */
    CHECK(listed("\\Projects\\Song.flp", size));
    CHECK(ss_filedlg_saved_poll() == NULL);   /* reported once */
}

static void test_reopening_is_a_baseline_again(void)
{
    int i;

    CHECK(pick('R', PROJECT, 1, strlen("project reopened")));
    for (i = 0; i < 4; i++) CHECK(ss_filedlg_saved_poll() == NULL);
    engine_writes(PROJECT, "saved again after the reopening");
    CHECK(ss_filedlg_saved_poll() == NULL);
    CHECK(listed("\\Projects\\Song.flp", strlen("saved again after the reopening")));
}

static void test_opened_file_that_is_not_a_project_is_not_watched(void)
{
    int i;

    CHECK(pick('R', SAMPLE, 1, strlen("wav bytes")));
    engine_writes(SAMPLE, "a write to a sample");
    for (i = 0; i < 4; i++) CHECK(ss_filedlg_saved_poll() == NULL);
}

static void test_save_target_is_listed_as_before(void)
{
    const char *bytes = "exported project";

    CHECK(pick('S', EXPORT, 0, 0));
    engine_writes(EXPORT, bytes);
    CHECK(ss_filedlg_saved_poll() == NULL);
    CHECK(listed("\\Projects\\Export.flp", strlen(bytes)));
    CHECK(ss_filedlg_saved_poll() == NULL);
}

/* the engine creates a new project without a dialog: the open for writing (the file exists, empty) is offered to the watch list, and the write that follows is listed once */
static void test_new_project_written_without_a_dialog_is_listed_once(void)
{
    const char *bytes = "new project written without a dialog";
    uint16_t *w = wdup_utf8(NEWPROJECT);
    int i;

    CHECK(ss_vfs_put_host_file(w, 1, 0, 0x20, 0) == 0);
    ss_filedlg_saved_write_open(w);
    free(w);
    for (i = 0; i < 4; i++) CHECK(ss_filedlg_saved_poll() == NULL);
    engine_writes(NEWPROJECT, bytes);
    CHECK(ss_filedlg_saved_poll() == NULL);
    CHECK(listed("\\Projects\\New.flp", strlen(bytes)));
    CHECK(ss_filedlg_saved_poll() == NULL);
}

/* an open for writing that writes nothing lists nothing; a sample opened for writing is not a project and is not watched */
static void test_write_open_without_a_write_lists_nothing(void)
{
    uint16_t *w = wdup_utf8(NEWPROJECT);
    int i;

    ss_filedlg_saved_write_open(w);
    free(w);
    for (i = 0; i < 4; i++) CHECK(ss_filedlg_saved_poll() == NULL);
    w = wdup_utf8(SAMPLE);
    ss_filedlg_saved_write_open(w);
    free(w);
    engine_writes(SAMPLE, "a write to a sample opened for writing");
    for (i = 0; i < 4; i++) CHECK(ss_filedlg_saved_poll() == NULL);
}

static void test_existing_save_target_is_mounted_without_early_completion(void)
{
    uint64_t size, wt;
    unsigned opens;
    uint16_t *path = wdup_utf8(EXPORT);

    CHECK(pick('S', EXPORT, 1, 31));
    CHECK(ss_vfs_file_state(path, &size, &opens, &wt, NULL) == 2 && size == 31 && opens == 0);
    CHECK(ss_filedlg_saved_poll() == NULL);
    CHECK(ss_filedlg_saved_poll() == NULL);
    engine_writes(EXPORT, "replacement");
    CHECK(ss_filedlg_saved_poll() == NULL);
    CHECK(listed("\\Projects\\Export.flp", strlen("replacement")));
    free(path);
}

int main(void)
{
    test_opening_lists_nothing();
    test_direct_save_is_listed_after_it_has_finished();
    test_reopening_is_a_baseline_again();
    test_opened_file_that_is_not_a_project_is_not_watched();
    test_save_target_is_listed_as_before();
    test_new_project_written_without_a_dialog_is_listed_once();
    test_write_open_without_a_write_lists_nothing();
    test_existing_save_target_is_mounted_without_early_completion();
    printf("ok\n");
    return 0;
}
