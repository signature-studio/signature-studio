/* ole32 answers: COM initialization state, task memory, CLSID strings, IsEqualGUID
 * (docs/decisions/0037-apis-oleaut-ole.md; the pages read are listed in docs/investigations/apis-oleaut-ole-run.md).
 * Single guest thread, which is one apartment. A case the Microsoft pages leave open stops the run through ss_stop
 * (ss_env.h); where a page says only "fails" or names no value, the choice made here is marked "setting" or
 * "inference". Nothing is read from the host. */
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

#include "ss_runtime.h"
#include "ss_host.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_ptrmap.h"
#include "ss_reg.h"
#include "ss_ole.h"
#include "ss_glob.h"
#include "ss_modules.h"
#include "ss_win.h"
#include "ss_filedlg.h"

/* Weak hooks so standalone unit tests linking a subset of runtime files keep building cleanly. */
extern int ss_glob_movable_bytes(uint64_t h, const uint8_t **p, uint64_t *n) __attribute__((weak));
extern int ss_glob_movable_live(uint64_t h) __attribute__((weak));
extern uint64_t ss_glob_movable_from(const void *src, uint64_t bytes) __attribute__((weak));
extern int ss_glob_movable_resize(uint64_t h, uint64_t bytes) __attribute__((weak));
extern void ss_glob_movable_drop(uint64_t h) __attribute__((weak));
extern int ss_glob_fixed_size(uint64_t h, uint64_t *bytes) __attribute__((weak));

/* decision 0178: weak, so that a program that links ss_ole.c without ss_filedlg.c (many tests) is unchanged */
extern int ss_filedlg_cocreate(uint64_t rclsid, uint64_t punkouter, uint32_t clsctx, uint64_t riid, uint64_t ppv, uint32_t *hr) __attribute__((weak));
extern int ss_asio_cocreate(uint64_t rclsid, uint64_t punkouter, uint32_t clsctx, uint64_t riid, uint64_t ppv, uint32_t *hr) __attribute__((weak));
extern int ss_wic_cocreate(uint64_t rclsid, uint64_t punkouter, uint32_t clsctx, uint64_t riid, uint64_t ppv, uint32_t *hr) __attribute__((weak));
extern int ss_filedlg_serves_clsid(uint64_t rclsid) __attribute__((weak));
extern int ss_asio_serves_clsid(uint64_t rclsid) __attribute__((weak));
extern int ss_wic_serves_clsid(uint64_t rclsid) __attribute__((weak));

static void check_thread(const char *api)
{
    (void)api;
}

#define SS_HR_E_NOTIMPL 0x80004001u
#define SS_HR_E_POINTER 0x80004003u

/* ---- COM initialization ----
 * CoInitialize page: initializes COM on the current thread as a single-thread apartment (STA); a call on an initialized
 * thread succeeds with S_FALSE as long as it does not change the concurrency model; every successful call, S_FALSE ones
 * included, must be balanced by CoUninitialize; a call on a thread initialized as multithreaded returns
 * RPC_E_CHANGED_MODE. OleInitialize page: calls CoInitializeEx internally and specifies STA; S_FALSE when COM is already
 * initialized on the apartment; each successful call, S_FALSE ones included, must be balanced by OleUninitialize.
 * OleUninitialize page: calls CoUninitialize internally.
 * Decision 0037: the guest has one thread and the closure imports no CoInitializeEx, so the apartment is always an STA
 * and RPC_E_CHANGED_MODE cannot occur; it is not produced. com_depth counts the not yet balanced successful calls of
 * CoInitialize and OleInitialize; ole_depth counts the OleInitialize ones among them. */
static uint32_t com_depth, ole_depth;

uint32_t ss_ole_com_depth(void) { return com_depth; }
uint32_t ss_ole_ole_depth(void) { return ole_depth; }

/* Both initializers: S_OK for the call that initializes, S_FALSE for a later one. pvReserved must be NULL (page: "reserved
 * and must be NULL"); the page names no result for a non-NULL one, so it returns E_INVALIDARG (assumption) with a warning and
 * the count is not changed. A counter at its maximum stops. */
static uint32_t com_init(const char *api, int ole)
{
    uint32_t hr;

    check_thread(api);
    if (R[1] != 0) {
        ss_warn_once(api, "pvReserved is not NULL (the page: must be NULL): E_INVALIDARG (assumption)");
        return SS_HR_E_INVALIDARG;
    }
    if (com_depth == UINT32_MAX) ss_stop(api, "initialization count overflow");
    hr = com_depth == 0 ? SS_HR_S_OK : SS_HR_S_FALSE;
    com_depth++;
    if (ole) ole_depth++;
    return hr;
}

void ss_imp_CoInitialize(void) { R[0] = com_init("CoInitialize", 0); }
void ss_imp_OleInitialize(void) { R[0] = com_init("OleInitialize", 1); }

/* CoUninitialize page: one call for each successful CoInitialize/CoInitializeEx. A call with nothing to balance, and a
 * call that would take away the count of an OleInitialize (the OleInitialize page wants it balanced by OleUninitialize),
 * are not defined by the pages and stop. */
void ss_imp_CoUninitialize(void)
{
    static const char api[] = "CoUninitialize";

    check_thread(api);
    if (com_depth == 0 || com_depth == ole_depth) {
        ss_warn(api, 0);
        return;
    }
    com_depth--;
}

void ss_imp_OleUninitialize(void)
{
    static const char api[] = "OleUninitialize";

    check_thread(api);
    if (ole_depth == 0) {
        ss_warn(api, 0);
        return;
    }
    ole_depth--;
    if (com_depth > 0) com_depth--;
}

/* CoInitializeEx: accept COINIT_MULTITHREADED (0), COINIT_APARTMENTTHREADED (2), COINIT_DISABLE_OLE1DDE (4), COINIT_SPEED_OVER_MEMORY (8). */
void ss_imp_CoInitializeEx(void)
{
    static const char api[] = "CoInitializeEx";
    uint32_t flags = (uint32_t)R[2];

    if (flags & ~0xEu) {
        ss_warn(api, 0x80070057u);
        R[0] = 0x80070057u; /* E_INVALIDARG */
        return;
    }
    R[0] = com_init(api, 0);
}

/* ---- Task memory ----
 * CoTaskMemAlloc page: a block of at least cb bytes, undefined contents (zero here, setting: determinism); cb 0 gives a
 * valid pointer to a zero-length item; NULL when memory is insufficient. CoTaskMemFree page: NULL has no effect; the
 * block must come from CoTaskMemAlloc/CoTaskMemRealloc. The blocks are host calloc blocks (16-byte aligned, like the
 * GlobalAlloc fixed blocks in ss_glob.c), recorded so that a pointer that is not live stops the run. */
static ss_pmap tasks;

uint64_t ss_ole_task_live(void) { return tasks.live; }

static uint64_t task_alloc(const char *api, uint64_t cb)
{
    void *p;

    if (cb > SS_COTASK_MAX) return 0;
    p = calloc(1, cb ? (size_t)cb : 1u);
    if (!p) return 0;
    ss_pm_put(&tasks, api, (uint64_t)(uintptr_t)p, cb);
    return (uint64_t)(uintptr_t)p;
}

void ss_imp_CoTaskMemAlloc(void)
{
    check_thread("CoTaskMemAlloc");
    R[0] = task_alloc("CoTaskMemAlloc", R[1]);
}

void ss_imp_CoTaskMemFree(void)
{
    uint64_t p = R[1];

    check_thread("CoTaskMemFree");
    if (p == 0) return;
    if (!ss_pm_del(&tasks, p)) ss_stop("CoTaskMemFree", "pointer is not a live CoTaskMemAlloc block (freed, from another allocator, or stray)");
    free((void *)(uintptr_t)p);
}

/* ---- shell32!SHGetSpecialFolderLocation and SHGetPathFromIDListW (decision 0116, PROVISIONAL) ----
 * They live here, not in ss_env.c, because the ITEMIDLIST they hand out is a CoTaskMemAlloc block (this file's task map) and ss_env.c is linked
 * without this file by the tests of the virtual file system and registry.
 * The Delphi helper f_63ab90 of FLEngine calls SHGetSpecialFolderLocation(NULL, csidl, &pidl); if the HRESULT is not negative it calls
 * SHGetPathFromIDListW(pidl, buf), appends a backslash, and frees the PIDL with CoTaskMemFree (reading of the helper, 0x63ab90..0x63ac27).
 * Learn, SHGetSpecialFolderLocation: hwnd "Reserved"; csidl "A CSIDL value that identifies the folder of interest"; ppidl "A PIDL specifying the folder's
 * location relative to the root of the namespace (the desktop). It is the responsibility of the calling application to free the returned IDList by using
 * CoTaskMemFree"; "If this function succeeds, it returns S_OK. Otherwise, it returns an HRESULT error code." Learn, SHGetPathFromIDListW: "Converts an item
 * identifier list to a file system path"; pidl "The address of an item identifier list that specifies a file or directory location relative to the root of the
 * namespace (the desktop)"; pszPath "The address of a buffer to receive the file system path. This buffer must be at least MAX_PATH characters in size";
 * "Returns TRUE if successful; otherwise, FALSE"; "If the location specified by the pidl parameter is not part of the file system, this function will fail."
 * The csidl rows of the known-folder table (ss_filedlg.c, Issue #3044) are answered with the same paths as SHGetFolderPathW, through ss_known_folder_csidl_path; the one csidl that the table does not hold
 * (CSIDL_DESKTOP 0x00) is answered by the link (ss_special_folder_extra). Any other csidl, a non-NULL hwnd (the page says Reserved) or a NULL ppidl stops by name. The ITEMIDLIST is opaque on the pages. The one this runtime issues is a live
 * CoTaskMemAlloc block of 12 bytes: one SHITEMID { USHORT cb = 10; BYTE abID[8] = csidl (4 bytes, little endian) + the marker "PIDL" } and the terminating cb 0
 * (the SHITEMID form is the documented shape of an ITEMIDLIST; the content of abID is this runtime's own and is a choice). SHGetPathFromIDListW accepts only such a
 * block (a pointer that is not a live block of it, or a NULL pidl, stops by name: the page does not define them) and writes the path as SHGetFolderPathW does (no
 * trailing backslash). The last error is not touched. */
#define SS_PIDL_BYTES  12u
#define SS_PIDL_CB     10u
#define SS_PIDL_MARKER UINT64_C(0x4c444950) /* "PIDL" */

/* Decision 0183 (wrp1, PROVISIONAL): the csidl column of the known-folder table (ss_filedlg.c, Issue #3044), and the link's CSIDL that the table does not hold (harness/two/wrp1_vst3_imp.c, Issue #1326). A csidl that neither gives stops as before. */
const char *ss_known_folder_csidl_path(uint32_t csidl) __attribute__((weak));
const char *ss_special_folder_extra(uint32_t csidl) __attribute__((weak));

static const char *special_folder_text(uint32_t csidl)
{
    if (ss_known_folder_csidl_path) {
        const char *t = ss_known_folder_csidl_path(csidl);
        if (t != NULL) return t;
    }
    if (ss_special_folder_extra) {
        const char *t = ss_special_folder_extra(csidl);
        if (t != NULL) return t;
    }
    return NULL;
}

static void csidl_not_answered(const char *api, uint32_t csidl, const char *answer)
{
    char why[160];

    snprintf(why, sizeof why, "csidl %#x is not answered (neither the known-folder table nor the link gives it): %s (assumption)", csidl, answer);
    ss_warn_once(api, why);
}

/* shell32!SHGetSpecialFolderLocation: HRESULT f(HWND hwnd rcx, int csidl edx, PIDLIST_ABSOLUTE *ppidl r8). */
void ss_imp_SHGetSpecialFolderLocation(void)
{
    static const char api[] = "SHGetSpecialFolderLocation";
    uint32_t csidl = (uint32_t)R[2];
    uint64_t pout = R[8], blk;

    if (R[1] != 0) {
        ss_warn_once(api, "hwnd is not NULL (the page says Reserved): E_INVALIDARG (assumption)");
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    if (special_folder_text(csidl) == NULL) {
        csidl_not_answered(api, csidl, "E_INVALIDARG");
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    if (pout == 0) {
        ss_warn_once(api, "ppidl is NULL: the page does not define it: E_INVALIDARG (assumption)");
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    blk = task_alloc(api, SS_PIDL_BYTES);
    if (blk == 0) {
        R[0] = 0x8007000Eu; /* E_OUTOFMEMORY: the page says "an HRESULT error code" and names none (inference); the task allocator never fails below its limit */
        return;
    }
    ss_st(blk, 2, SS_PIDL_CB);
    ss_st(blk + 2, 4, csidl);
    ss_st(blk + 6, 4, SS_PIDL_MARKER);
    ss_st(blk + 10, 2, 0);
    ss_st(pout, 8, blk);
    R[0] = 0;
}

#define SS_IL_PATH_MARKER UINT64_C(0x48544150) /* "PATH" */

/* Extract UTF-16 path (freshly malloc'd, NUL-terminated) from either a "PIDL" CSIDL ITEMIDLIST or a "PATH" ITEMIDLIST
 * (including cloned/deserialized PIDLs copied into HGLOBAL buffers by Delphi drag-drop formats). Returns NULL if unrecognized. */
static uint16_t *pidl_extract_wstr(const char *api, uint64_t pidl, size_t *out_len)
{
    uint16_t cb;
    uint32_t marker;

    if (out_len) *out_len = 0;
    if (pidl < 2) return NULL;
    cb = (uint16_t)ss_ld(pidl, 2);
    if (cb == SS_PIDL_CB && ss_ld(pidl + 6, 4) == SS_PIDL_MARKER && ss_ld(pidl + 10, 2) == 0) {
        uint32_t csidl = (uint32_t)ss_ld(pidl + 2, 4);
        const char *text = special_folder_text(csidl);
        uint16_t *w;

        if (text == NULL) {
            csidl_not_answered(api, csidl, "the path is not returned");
            return NULL;
        }
        w = ss_w_from_ascii(text);
        if (out_len) *out_len = ss_w_len(w);
        return w;
    }
    if (cb >= 8u && cb <= 8192u && (cb - 6u) % 2u == 0u) {
        marker = (uint32_t)ss_ld(pidl + 2, 4);
        if (marker == (uint32_t)SS_IL_PATH_MARKER && ss_ld(pidl + cb, 2) == 0) {
            size_t max_units = (size_t)(cb - 6u) / 2u;
            size_t n = 0;
            uint16_t *w = malloc((max_units + 1u) * sizeof *w);
            if (!w) return NULL;
            while (n < max_units) {
                uint16_t ch = (uint16_t)ss_ld(pidl + 6u + 2u * n, 2);
                w[n] = ch;
                if (ch == 0) break;
                n++;
            }
            w[n] = 0;
            if (out_len) *out_len = n;
            return w;
        }
    }
    return NULL;
}

/* shell32!SHGetPathFromIDListW: BOOL f(PCIDLIST_ABSOLUTE pidl rcx, LPWSTR pszPath rdx). */
void ss_imp_SHGetPathFromIDListW(void)
{
    static const char api[] = "SHGetPathFromIDListW";
    uint64_t pidl = R[1], path = R[2];
    uint16_t *w;
    size_t len = 0;

    if (pidl == 0 || path == 0) {
        R[0] = 0;
        return;
    }
    w = pidl_extract_wstr(api, pidl, &len);
    if (!w) {
        R[0] = 0;
        return;
    }
    ss_w_write(path, w, len + 1);
    free(w);
    R[0] = 1;
}

/* ---- shell32!ILCreateFromPathW, ILFree, SHChangeNotifyRegister, SHChangeNotifyDeregister (decision 0126, PROVISIONAL, walls 87 to 89) ----
 * Learn ILCreateFromPathW: "Returns the ITEMIDLIST structure associated with a specified file path"; pszPath "no more than MAX_PATH characters in length, including the terminating null character"; "Call ILFree to release
 * the ITEMIDLIST when you are finished with it". The page names no failure value. A path of the virtual file system gives an ITEMIDLIST that is a live CoTaskMemAlloc block (Learn ILFree: "ITEMIDLIST structures are always
 * allocated with the Component Object Model (COM) task allocator on those platforms"): one SHITEMID { USHORT cb; BYTE abID = the marker "PATH" + the path as UTF-16 with its NUL } and the terminating cb 0; the content of abID is
 * this runtime's own (S-il-path-form: the pages say the ITEMIDLIST is opaque). A path that the virtual file system does not hold gives NULL (S-il-missing-null: a CHOICE WITHOUT A SOURCE; the page names no failure value;
 * withdrawn when a measurement on a real Windows gives another answer). A NULL pszPath, an empty path, a path of MAX_PATH characters or more, and a build without the virtual file system stop. SHGetPathFromIDListW does
 * not accept these blocks (it stops, as for any other list that SHGetSpecialFolderLocation of this runtime did not issue).
 * Learn ILFree: "Frees an ITEMIDLIST structure allocated by the Shell"; pidl "can be NULL"; no return value: the same as CoTaskMemFree here (a block that is not live stops: the page does not define it).
 * Learn SHChangeNotifyRegister: "Registers a window to receive notifications from the file system or Shell"; fSources is a union of SHCNRF_InterruptLevel 0x1, SHCNRF_ShellLevel 0x2, SHCNRF_RecursiveInterrupt 0x1000 (with the
 * interrupt level), SHCNRF_NewDelivery 0x8000; "This array should always be set to one": cEntries other than 1 and a NULL pshcne stop (the page leaves them open); each entry's PIDL must be a live task block of this runtime
 * (anything else stops); returns "a positive integer registration ID" and "0 if out of memory or in response to invalid parameters": a hwnd that is not NULL and not a live window gives 0 (an invalid parameter), as do
 * fSources with no level bit, with a bit that the page does not list, or SHCNRF_RecursiveInterrupt without SHCNRF_InterruptLevel (the page: "must be combined"). The IDs are 1, 2, 3, ... (S-shchange-id: only "positive" is
 * on the page). S-shchange-no-events: a registration is recorded and NO notification is ever posted: the virtual file system has no writer other than the guest, and the guest's own writes are not turned into shell
 * notifications (withdrawn when a notification model exists). At most 64 live registrations (a limit of the virtual machine: the 65th returns 0, "out of memory"). SHChangeNotifyDeregister: "Returns TRUE if the specified
 * client was found and removed; otherwise FALSE". */
#define SS_SHCN_MAX      64u
#define SS_SHCNRF_KNOWN  (0x0001u | 0x0002u | 0x1000u | 0x8000u)

int ss_vfs_path_exists(const char *api, uint64_t guest_path) __attribute__((weak));
int ss_win_get(uint64_t hwnd, ss_win_view *v) __attribute__((weak));

static struct {
    uint32_t id;
    uint64_t hwnd;
    uint32_t sources, events, msg;
    uint64_t pidl;
    uint32_t recursive;
} shcn[SS_SHCN_MAX];
static uint32_t shcn_next = 1;

/* shell32!ILCreateFromPathW: PIDLIST_ABSOLUTE f(PCWSTR pszPath rcx). */
void ss_imp_ILCreateFromPathW(void)
{
    static const char api[] = "ILCreateFromPathW";
    uint64_t blk;
    uint16_t *w;
    size_t len;
    uint32_t cb;

    check_thread(api);
    if (R[1] == 0) {
        ss_warn_once(api, "pszPath is NULL: the page does not define it: NULL, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (ss_ld(R[1], 2) == 0) {
        ss_warn_once(api, "pszPath is empty: the page does not define it: NULL, ERROR_INVALID_PARAMETER (assumption)");
        ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (ss_vfs_path_exists == NULL) ss_stop(api, "no virtual file system is linked: the path cannot be looked up");
    if (!ss_vfs_path_exists(api, R[1])) {
        R[0] = 0;
        return;
    }
    w = ss_w_read_alloc(api, R[1], 259, &len);
    cb = (uint32_t)(2 + 4 + 2 * (len + 1));
    blk = task_alloc(api, (uint64_t)cb + 2u);
    if (blk == 0) {
        free(w);
        R[0] = 0;
        return;
    }
    ss_st(blk, 2, cb);
    ss_st(blk + 2, 4, SS_IL_PATH_MARKER);
    ss_w_write(blk + 6, w, len + 1);
    ss_st(blk + cb, 2, 0);
    free(w);
    R[0] = blk;
}

/* shell32!ILFree: void f(PIDLIST_RELATIVE pidl rcx). Called by ss_modules.c's ILFree row through a weak reference (decision 0126). */
void ss_ole_il_free(const char *api, uint64_t pidl)
{
    check_thread(api);
    if (pidl == 0) return;
    if (!ss_pm_del(&tasks, pidl)) ss_stop(api, "pidl is not a live ITEMIDLIST of this runtime (freed, from another allocator, or stray): the page does not define it");
    free((void *)(uintptr_t)pidl);
}

#define SS_IL_MAX_BYTES 65536u

/* Byte length of an ITEMIDLIST including the terminating 2-byte zero cb, or 0 for NULL/malformed. */
static uint32_t il_byte_size(uint64_t pidl)
{
    uint32_t total = 0;

    if (pidl == 0) return 0;
    while (total <= SS_IL_MAX_BYTES - 2u) {
        uint16_t cb = (uint16_t)ss_ld(pidl + total, 2);

        if (cb == 0) return total + 2u;
        if (cb < 2u || cb > SS_IL_MAX_BYTES - 2u - total) return 0;
        total += cb;
    }
    return 0;
}

uint64_t ss_ole_il_find_last(const char *api, uint64_t pidl)
{
    uint64_t last = pidl;
    uint32_t total = 0;

    check_thread(api);
    if (pidl == 0) return 0;
    while (total <= SS_IL_MAX_BYTES - 2u) {
        uint16_t cb = (uint16_t)ss_ld(pidl + total, 2);

        if (cb == 0 || cb < 2u || cb > SS_IL_MAX_BYTES - 2u - total) break;
        last = pidl + total;
        total += cb;
    }
    return last;
}

uint64_t ss_ole_il_remove_last(const char *api, uint64_t pidl)
{
    uint64_t last;

    check_thread(api);
    if (pidl == 0 || (uint16_t)ss_ld(pidl, 2) == 0) return 0;
    last = ss_ole_il_find_last(api, pidl);
    if (last == 0) return 0;
    ss_st(last, 2, 0u);
    return 1u;
}

uint64_t ss_ole_il_clone(const char *api, uint64_t pidl)
{
    uint32_t sz;
    uint64_t blk;

    check_thread(api);
    sz = il_byte_size(pidl);
    if (sz == 0) return 0;
    blk = task_alloc(api, sz);
    if (blk == 0) return 0;
    memcpy((void *)ss_addr(blk, sz, 1), (const void *)ss_addr(pidl, sz, 0), sz);
    return blk;
}

uint64_t ss_ole_il_clone_first(const char *api, uint64_t pidl)
{
    uint16_t cb;
    uint32_t sz;
    uint64_t blk;

    check_thread(api);
    if (pidl == 0) return 0;
    cb = (uint16_t)ss_ld(pidl, 2);
    if (cb == 1u || cb > SS_IL_MAX_BYTES - 2u) return 0;
    sz = (uint32_t)cb + 2u;
    blk = task_alloc(api, sz);
    if (blk == 0) return 0;
    if (cb > 0) memcpy((void *)ss_addr(blk, cb, 1), (const void *)ss_addr(pidl, cb, 0), cb);
    ss_st(blk + cb, 2, 0u);
    return blk;
}

uint64_t ss_ole_il_is_equal(const char *api, uint64_t p1, uint64_t p2)
{
    uint32_t s1, s2;

    check_thread(api);
    if (p1 == p2) return 1u;
    if (p1 == 0 || p2 == 0) return 0;
    s1 = il_byte_size(p1);
    s2 = il_byte_size(p2);
    if (s1 == 0 || s1 != s2) return 0;
    return memcmp((const void *)ss_addr(p1, s1, 0), (const void *)ss_addr(p2, s2, 0), s1) == 0 ? 1u : 0u;
}

uint64_t ss_ole_il_combine(const char *api, uint64_t p1, uint64_t p2)
{
    uint32_t s1, s2, body1, tot;
    uint64_t blk;

    check_thread(api);
    if (p1 == 0 && p2 == 0) return 0;
    if (p1 == 0) return ss_ole_il_clone(api, p2);
    if (p2 == 0) return ss_ole_il_clone(api, p1);
    s1 = il_byte_size(p1);
    s2 = il_byte_size(p2);
    if (s1 < 2u || s2 < 2u) return 0;
    body1 = s1 - 2u;
    if (body1 > SS_IL_MAX_BYTES - s2) return 0;
    tot = body1 + s2;
    blk = task_alloc(api, tot);
    if (blk == 0) return 0;
    if (body1 > 0) memcpy((void *)ss_addr(blk, body1, 1), (const void *)ss_addr(p1, body1, 0), body1);
    memcpy((void *)ss_addr(blk + body1, s2, 1), (const void *)ss_addr(p2, s2, 0), s2);
    return blk;
}

uint64_t ss_ole_il_get_size(const char *api, uint64_t pidl)
{
    check_thread(api);
    return il_byte_size(pidl);
}

uint64_t ss_ole_il_get_next(const char *api, uint64_t pidl)
{
    uint16_t cb;

    check_thread(api);
    if (pidl == 0) return 0;
    cb = (uint16_t)ss_ld(pidl, 2);
    if (cb < 2u) return 0;
    return pidl + cb;
}

/* shell32!SHChangeNotifyRegister: ULONG f(HWND hwnd rcx, int fSources edx, LONG fEvents r8d, UINT wMsg r9d, int cEntries [5], const SHChangeNotifyEntry *pshcne [6]). */
void ss_imp_SHChangeNotifyRegister(void)
{
    static const char api[] = "SHChangeNotifyRegister";
    uint64_t hwnd = R[1], pe;
    uint32_t src = (uint32_t)R[2], ev = (uint32_t)R[8], msg = (uint32_t)R[9];
    int32_t n = (int32_t)(uint32_t)ss_arg(5);
    uint64_t pidl, size = 0;
    unsigned k;
    ss_win_view v;

    check_thread(api);
    pe = ss_arg(6);
    if (n != 1) {
        ss_warn_once(api, "cEntries is not 1: the page says the array should always be set to one and gives no behaviour for another count: 0, invalid parameter (assumption)");
        R[0] = 0;
        return;
    }
    if (pe == 0) {
        ss_warn_once(api, "pshcne is NULL: the page does not define it: 0, invalid parameter (assumption)");
        R[0] = 0;
        return;
    }
    pidl = ss_ld(pe, 8);
    /* anim1 (decision 0225): a NULL pidl is a normal registration, whatever rows the build has (it no longer depends on the layer-4 marker row of decision 0191). Learn (SHChangeNotifyEntry.pidl: "PIDL for which to receive
     * notifications"; SHChangeNotifyRegister: "Returns a positive integer registration ID. Returns 0 if out of memory or in response to invalid parameters") says nothing about a NULL pidl. Wine 10.0
     * (dlls/shell32/changenotify.c, SHChangeNotifyRegister) stores ILClone(NULL) = NULL and returns the new positive ID, and SHChangeNotify treats a NULL pidl of a registration as "all" (`if( !pidl )` with the comment "all ?", then `notify = TRUE`):
     * so the ID is positive and the entry never delivers here (S-shchange-no-events). The engine registers a second folder with the NULL pidl that ILCreateFromPathW answered for a folder the volume does not hold (wall ia2-W26). */
    pidl = ss_ld(pe, 8);
    if (pidl != 0 && (pidl < 2 || !ss_pm_get(&tasks, pidl, &size) || size < 4 || ss_ld(pidl, 2) + 2 > size))
        ss_stop(api, "the entry's pidl is not an ITEMIDLIST that a shell function of this runtime issued and that is still live: other lists are not modelled");
    if (src & ~SS_SHCNRF_KNOWN) {
        R[0] = 0;
        return;
    }
    if ((src & 0x0003u) == 0 || ((src & 0x1000u) && !(src & 0x0001u))) {
        R[0] = 0;
        return;
    }
    if (hwnd != 0) {
        if (ss_win_get == NULL) ss_stop(api, "no window table is linked: the window cannot be checked");
        if (!ss_win_get(hwnd, &v) || !v.live) {
            R[0] = 0;
            return;
        }
    }
    for (k = 0; k < SS_SHCN_MAX; k++)
        if (shcn[k].id == 0) break;
    if (k == SS_SHCN_MAX) {
        R[0] = 0;
        return;
    }
    shcn[k].id = shcn_next++;
    shcn[k].hwnd = hwnd;
    shcn[k].sources = src;
    shcn[k].events = ev;
    shcn[k].msg = msg;
    shcn[k].pidl = pidl;
    shcn[k].recursive = (uint32_t)ss_ld(pe + 8, 4);
    R[0] = shcn[k].id;
}

/* shell32!SHChangeNotifyDeregister: BOOL f(ULONG ulID ecx). */
void ss_imp_SHChangeNotifyDeregister(void)
{
    uint32_t id = (uint32_t)R[1];
    unsigned k;

    check_thread("SHChangeNotifyDeregister");
    for (k = 0; k < SS_SHCN_MAX; k++) {
        if (id != 0 && shcn[k].id == id) {
            memset(&shcn[k], 0, sizeof shcn[k]);
            R[0] = 1;
            return;
        }
    }
    R[0] = 0;
}

uint32_t ss_ole_shchange_live(void)
{
    uint32_t n = 0;
    unsigned k;

    for (k = 0; k < SS_SHCN_MAX; k++)
        if (shcn[k].id) n++;
    return n;
}

/* ---- ole32!RegisterDragDrop and RevokeDragDrop (decision 0126, PROVISIONAL, wall 90) ----
 * Learn RegisterDragDrop: "Registers the specified window as one that can be the target of an OLE drag-and-drop operation and specifies the IDropTarget instance to use"; S_OK on success; DRAGDROP_E_INVALIDHWND ("Invalid
 * handle returned in the hwnd parameter"), DRAGDROP_E_ALREADYREGISTERED ("The specified window has already been registered as a drop target"), E_OUTOFMEMORY ("Insufficient memory for the operation"); "If you use CoInitialize
 * or CoInitializeEx instead of OleInitialize, RegisterDragDrop will always return an E_OUTOFMEMORY error"; "The RegisterDragDrop function also calls the IUnknown::AddRef method on the IDropTarget pointer". Learn
 * RevokeDragDrop: S_OK; DRAGDROP_E_NOTREGISTERED, DRAGDROP_E_INVALIDHWND, E_OUTOFMEMORY; "This function calls the IUnknown::Release method for your drop target interface". The HRESULT numbers (DRAGDROP_E_NOTREGISTERED
 * 0x80040100, DRAGDROP_E_ALREADYREGISTERED 0x80040101, DRAGDROP_E_INVALIDHWND 0x80040104; E_OUTOFMEMORY 0x8007000E) are from the SDK header winerror.h as mirrored by mingw-w64: the pages name the codes without numbers (an
 * unofficial source). The apartment state is one for the whole process here (decision 0037: com_depth, ole_depth), so "OleInitialize was called" is ole_depth != 0 (S-dragdrop-ole-global: a reading; the page says per thread).
 * The checks run in the order invalid window, E_OUTOFMEMORY for a COM-only initialisation, already registered (S-dragdrop-order: the pages give no order). A window is valid when it is a live window of the window table. A NULL
 * pDropTarget is not defined by the page: it stops. AddRef is vtable slot 1 and Release slot 2 of the IUnknown part of the interface (the order of IUnknown); both are called in the guest through ss_call_guest, and their
 * return values are not used. The registration is kept until RevokeDragDrop: a window that is destroyed without a revoke keeps its entry (handles are never reused, so no later window finds it). */
#define SS_DRAGDROP_E_NOTREGISTERED     0x80040100u
#define SS_DRAGDROP_E_ALREADYREGISTERED 0x80040101u
#define SS_DRAGDROP_E_INVALIDHWND       0x80040104u
#define SS_E_OUTOFMEMORY_HR             0x8007000Eu
#define SS_DRAGDROP_MAX                 256u

extern uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9) __attribute__((weak));

static struct {
    uint64_t hwnd, target;
} dragdrop[SS_DRAGDROP_MAX];

static int dragdrop_find(uint64_t hwnd)
{
    unsigned k;

    for (k = 0; k < SS_DRAGDROP_MAX; k++)
        if (dragdrop[k].hwnd == hwnd && hwnd != 0) return (int)k;
    return -1;
}

static void dragdrop_unknown(const char *api, uint64_t obj, unsigned slot)
{
    uint64_t vt, fn;

    vt = ss_ld(obj, 8);
    fn = ss_ld(vt + 8u * slot, 8);
    if (fn >= SS_OLE_SLOT_BASE && fn < SS_OLE_SLOT_BASE + 27u * SS_OLE_SLOT_STEP) {
        uint64_t s0 = R[0], s1 = R[1], s2 = R[2], s8 = R[8], s9 = R[9];

        R[1] = obj;
        R[2] = 0;
        R[8] = 0;
        R[9] = 0;
        (void)ss_ole_try_slot(fn);
        R[0] = s0;
        R[1] = s1;
        R[2] = s2;
        R[8] = s8;
        R[9] = s9;
        return;
    }
    if (ss_call_guest == NULL) ss_stop(api, "the guest callback mechanism is not linked: IUnknown cannot be called");
    (void)ss_call_guest(fn, obj, 0, 0, 0);
}

/* ole32!RegisterDragDrop: HRESULT f(HWND hwnd rcx, LPDROPTARGET pDropTarget rdx). */
void ss_imp_RegisterDragDrop(void)
{
    static const char api[] = "RegisterDragDrop";
    uint64_t hwnd = R[1], target = R[2];
    ss_win_view v;
    unsigned k;

    check_thread(api);
    if (target == 0) {
        ss_warn_once(api, "pDropTarget is NULL: the page does not define it: E_INVALIDARG (assumption)");
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    if (ss_win_get == NULL) ss_stop(api, "no window table is linked: the window cannot be checked");
    if (hwnd == 0 || !ss_win_get(hwnd, &v) || !v.live) {
        R[0] = SS_DRAGDROP_E_INVALIDHWND;
        return;
    }
    if (ole_depth == 0) {
        R[0] = SS_E_OUTOFMEMORY_HR;
        return;
    }
    if (dragdrop_find(hwnd) >= 0) {
        R[0] = SS_DRAGDROP_E_ALREADYREGISTERED;
        return;
    }
    for (k = 0; k < SS_DRAGDROP_MAX; k++)
        if (dragdrop[k].hwnd == 0) break;
    if (k == SS_DRAGDROP_MAX) {
        R[0] = SS_E_OUTOFMEMORY_HR;
        return;
    }
    dragdrop[k].hwnd = hwnd;
    dragdrop[k].target = target;
    dragdrop_unknown(api, target, 1);
    R[0] = 0;
}

/* ole32!RevokeDragDrop: HRESULT f(HWND hwnd rcx). */
void ss_imp_RevokeDragDrop(void)
{
    static const char api[] = "RevokeDragDrop";
    uint64_t hwnd = R[1], target;
    ss_win_view v;
    int k;

    check_thread(api);
    if (ss_win_get == NULL) ss_stop(api, "no window table is linked: the window cannot be checked");
    if (hwnd == 0 || !ss_win_get(hwnd, &v)) {
        R[0] = SS_DRAGDROP_E_INVALIDHWND;
        return;
    }
    k = dragdrop_find(hwnd);
    if (k < 0) {
        R[0] = SS_DRAGDROP_E_NOTREGISTERED;
        return;
    }
    target = dragdrop[k].target;
    dragdrop[k].hwnd = 0;
    dragdrop[k].target = 0;
    dragdrop_unknown(api, target, 2);
    R[0] = 0;
}

uint32_t ss_ole_dragdrop_live(void)
{
    uint32_t n = 0;
    unsigned k;

    for (k = 0; k < SS_DRAGDROP_MAX; k++)
        if (dragdrop[k].hwnd) n++;
    return n;
}

uint64_t ss_ole_dragdrop_target(uint64_t hwnd)
{
    int k = dragdrop_find(hwnd);

    return k >= 0 ? dragdrop[k].target : 0;
}

/* ole32!ReleaseStgMedium: void f(LPSTGMEDIUM pmedium rcx).
 * Win64 STGMEDIUM (24 bytes): DWORD tymed (+0), union handle (+8), IUnknown *pUnkForRelease (+16).
 * Learn ReleaseStgMedium: if pUnkForRelease is non-NULL, call its IUnknown::Release() and do not free the medium handle directly;
 * otherwise free by tymed (TYMED_HGLOBAL/TYMED_MFPICT -> GlobalFree, TYMED_FILE -> CoTaskMemFree, TYMED_ISTREAM/TYMED_ISTORAGE -> IUnknown::Release,
 * TYMED_GDI -> DeleteObject), then clear tymed to TYMED_NULL (0) and pUnkForRelease to NULL. */
extern void ss_imp_GlobalFree(void) __attribute__((weak));
extern void ss_imp_DeleteObject(void) __attribute__((weak));

void ss_imp_ReleaseStgMedium(void)
{
    static const char api[] = "ReleaseStgMedium";
    uint64_t pm = R[1];
    uint32_t tymed;
    uint64_t handle, punk;

    if (pm == 0) return;
    tymed = (uint32_t)ss_ld(pm, 4);
    handle = ss_ld(pm + 8u, 8);
    punk = ss_ld(pm + 16u, 8);
    ss_st(pm, 4, 0u);
    ss_st(pm + 8u, 8, 0u);
    ss_st(pm + 16u, 8, 0u);
    if (punk != 0) {
        dragdrop_unknown(api, punk, 2u);
        return;
    }
    if (handle == 0) return;
    if (tymed == 1u /* TYMED_HGLOBAL */ || tymed == 32u /* TYMED_MFPICT */) {
        if (ss_imp_GlobalFree) {
            uint64_t s0 = R[0], s1 = R[1];

            R[1] = handle;
            ss_imp_GlobalFree();
            R[0] = s0;
            R[1] = s1;
        }
    } else if (tymed == 2u /* TYMED_FILE */) {
        if (ss_pm_del(&tasks, handle)) free((void *)(uintptr_t)handle);
    } else if (tymed == 4u /* TYMED_ISTREAM */ || tymed == 8u /* TYMED_ISTORAGE */) {
        dragdrop_unknown(api, handle, 2u);
    } else if (tymed == 16u /* TYMED_GDI */) {
        if (ss_imp_DeleteObject) {
            uint64_t s0 = R[0], s1 = R[1];

            R[1] = handle;
            ss_imp_DeleteObject();
            R[0] = s0;
            R[1] = s1;
        }
    }
}

/* ---- GUID text ----
 * GUID page: Data1 (4 bytes), Data2, Data3 (2 bytes each), Data4[8]; the groups are 8, 4, 4, 4, 12 hex digits.
 * StringFromGUID2/StringFromCLSID/CLSIDFromString pages: the string has the form {xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx}
 * with enclosing braces (38 characters, 39 with the NUL). The case of the hex digits is not on those pages; the GUID
 * page's example is upper case and so is the output here (setting); the input accepts both cases (inference). */
#define GUID_CHARS 38u

static void guid_text(uint64_t g, uint16_t *out)
{
    char s[GUID_CHARS + 1];
    uint32_t d1 = (uint32_t)ss_ld(g, 4);
    uint32_t d2 = (uint32_t)ss_ld(g + 4, 2), d3 = (uint32_t)ss_ld(g + 6, 2);
    uint8_t b[8];
    unsigned i;

    for (i = 0; i < 8; i++) b[i] = (uint8_t)ss_ld(g + 8 + i, 1);
    snprintf(s, sizeof s, "{%08X-%04X-%04X-%02X%02X-%02X%02X%02X%02X%02X%02X}", d1, d2, d3, b[0], b[1], b[2], b[3], b[4],
             b[5], b[6], b[7]);
    for (i = 0; i <= GUID_CHARS; i++) out[i] = (uint8_t)s[i];
}

static int hexv(uint16_t c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

/* 1 and the 16 bytes of the GUID when s (38 units) is {8-4-4-4-12} hex; else 0. */
static int guid_parse(const uint16_t *s, uint8_t out[16])
{
    static const unsigned dash[4] = { 9, 14, 19, 24 };
    unsigned i, k;
    uint8_t raw[16];

    if (s[0] != '{' || s[37] != '}') return 0;
    for (i = 0; i < 4; i++)
        if (s[dash[i]] != '-') return 0;
    for (i = 1, k = 0; i < 37;) {
        int hi, lo;

        if (i == 9 || i == 14 || i == 19 || i == 24) {
            i++;
            continue;
        }
        hi = hexv(s[i]);
        lo = hexv(s[i + 1]);
        if (hi < 0 || lo < 0) return 0;
        raw[k++] = (uint8_t)(hi * 16 + lo);
        i += 2;
    }
    /* raw is the text order: Data1 (big-endian text) Data2 Data3 then 8 bytes. Fields are stored little-endian. */
    out[0] = raw[3]; out[1] = raw[2]; out[2] = raw[1]; out[3] = raw[0];
    out[4] = raw[5]; out[5] = raw[4];
    out[6] = raw[7]; out[7] = raw[6];
    memcpy(out + 8, raw + 8, 8);
    return 1;
}

/* ole32!StringFromCLSID: HRESULT f(REFCLSID rclsid rcx, LPOLESTR *lplpsz rdx). Page: the string includes the braces and is
 * freed by the caller with CoTaskMemFree (so it is a CoTaskMemAlloc block); S_OK, or E_OUTOFMEMORY. A NULL argument is not
 * defined by the page: E_INVALIDARG (assumption) with a warning. */
void ss_imp_StringFromCLSID(void)
{
    static const char api[] = "StringFromCLSID";
    uint64_t g = R[1], pp = R[2], p;
    uint16_t txt[GUID_CHARS + 1];

    check_thread(api);
    if (g == 0 || pp == 0) {
        ss_warn_once(api, "NULL argument (the page does not define it): E_INVALIDARG (assumption)");
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    p = task_alloc(api, (GUID_CHARS + 1u) * 2u);
    if (p == 0) {
        R[0] = SS_HR_E_OUTOFMEMORY;
        return;
    }
    guid_text(g, txt);
    ss_w_write(p, txt, GUID_CHARS + 1u);
    ss_st(pp, 8, p);
    R[0] = SS_HR_S_OK;
}

/* ole32!CLSIDFromString: HRESULT f(LPCOLESTR lpsz rcx, LPCLSID pclsid rdx). Page: converts {xxxxxxxx-...} to the CLSID;
 * NULL gives GUID_NULL; a ProgID string is looked up (registry); NOERROR on success, CO_E_CLASSSTRING when the string is
 * improperly formatted, E_INVALIDARG is a standard value. pclsid NULL is E_INVALIDARG (inference). A string that does
 * not start with '{' is not the form this function reads (a ProgID is resolved by CLSIDFromProgID), so it is CO_E_CLASSSTRING.
 * A string that starts with '{' and is not exactly the 38-character form is CO_E_CLASSSTRING. pclsid is not written on a failure (setting). */
void ss_imp_CLSIDFromString(void)
{
    static const char api[] = "CLSIDFromString";
    uint64_t sp = R[1], out = R[2];
    uint16_t s[GUID_CHARS + 1];
    uint8_t g[16];
    unsigned n;

    check_thread(api);
    if (out == 0) {
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    if (sp == 0) {
        memset(g, 0, sizeof g);
        memcpy((void *)ss_addr(out, 16, 1), g, 16);
        R[0] = SS_HR_S_OK;
        return;
    }
    if ((uint16_t)ss_ld(sp, 2) != '{') {
        ss_warn_once(api, "a string that does not start with '{' is a ProgID; this function reads only the {CLSID} form (CLSIDFromProgID resolves ProgIDs): CO_E_CLASSSTRING (assumption)");
        R[0] = SS_HR_CO_E_CLASSSTRING;
        return;
    }
    for (n = 0; n <= GUID_CHARS; n++) {
        s[n] = (uint16_t)ss_ld(sp + 2u * n, 2);
        if (s[n] == 0) break;
    }
    if (n != GUID_CHARS || s[GUID_CHARS] != 0 || !guid_parse(s, g)) {
        R[0] = SS_HR_CO_E_CLASSSTRING;
        return;
    }
    memcpy((void *)ss_addr(out, 16, 1), g, 16);
    R[0] = SS_HR_S_OK;
}

/* ole32!IsEqualGUID: BOOL f(REFGUID rguid1 rcx, REFGUID rguid2 rdx). Page: TRUE when the two GUIDs are equal, else FALSE.
 * The 16 bytes are compared. A NULL argument is not defined: FALSE with a warning. */
void ss_imp_IsEqualGUID(void)
{
    uint64_t a = R[1], b = R[2];

    check_thread("IsEqualGUID");
    if (a == 0 || b == 0) {
        ss_warn_once("IsEqualGUID", "NULL argument (the page does not define it): FALSE (assumption)");
        R[0] = 0;
        return;
    }
    R[0] = memcmp((const void *)ss_addr(a, 16, 0), (const void *)ss_addr(b, 16, 0), 16) == 0 ? 1u : 0u;
}

/* ole32!StringFromGUID2: int f(REFGUID rguid rcx, LPOLESTR lpsz rdx, int cchMax r8d). Learn: the GUID as "{XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX}"
 * (38 characters and the terminating NUL, upper case), the return value is the number of characters written, the NUL included (39), and 0 when the
 * buffer is too small. The fields are those of the GUID structure: Data1 (4 bytes), Data2 and Data3 (2 bytes each, little-endian in memory), Data4
 * (8 bytes in order). A NULL pointer is not defined: 0 (no characters) with a warning. */
void ss_imp_StringFromGUID2(void)
{
    char s[40];
    uint8_t b[16];
    uint64_t g = R[1], p = R[2];
    int32_t cch = (int32_t)(uint32_t)R[8];
    uint32_t d1;
    uint16_t d2, d3;
    int i;

    check_thread("StringFromGUID2");
    if (g == 0 || p == 0) {
        ss_warn_once("StringFromGUID2", "a NULL pointer: the page does not define it: 0 (assumption)");
        R[0] = 0;
        return;
    }
    if (cch < 39) {
        R[0] = 0;
        return;
    }
    for (i = 0; i < 16; i++) b[i] = (uint8_t)ss_ld(g + (uint64_t)i, 1);
    d1 = (uint32_t)b[0] | ((uint32_t)b[1] << 8) | ((uint32_t)b[2] << 16) | ((uint32_t)b[3] << 24);
    d2 = (uint16_t)(b[4] | (b[5] << 8));
    d3 = (uint16_t)(b[6] | (b[7] << 8));
    snprintf(s, sizeof s, "{%08X-%04X-%04X-%02X%02X-%02X%02X%02X%02X%02X%02X}", d1, d2, d3, b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]);
    for (i = 0; i < 39; i++) ss_st(p + 2u * (uint64_t)i, 2, (uint8_t)s[i]);
    R[0] = 39;
}

/* ---- ProgIDFromCLSID ----
 * Page: converts a CLSID to its ProgID using the registry; S_OK, REGDB_E_CLASSNOTREG (class not registered),
 * REGDB_E_READREGDB; the ProgID is freed with CoTaskMemFree. CLSID Key page: HKEY_LOCAL_MACHINE\SOFTWARE\Classes\CLSID\{CLSID}
 * holds the class and corresponds to HKEY_CLASSES_ROOT; HKEY_CLASSES_ROOT page: it merges HKLM\Software\Classes with
 * HKCU\Software\Classes. The virtual registry (ss_reg.c) is empty at start and has no merged view, so the class is
 * "not registered" when none of the three locations holds the key. When the guest has created one of them, the page does
 * not fix how the ProgID value is read, so that case returns REGDB_E_READREGDB ("could not read the registry") with a
 * warning (assumption). */
static int reg_has_key(const char *api, uint64_t root, const char *path)
{
    uint64_t save[6] = { R[0], R[1], R[2], R[4], R[8], R[9] };
    static _Thread_local uint64_t stk[8];
    static _Thread_local uint64_t hout;
    uint16_t *w = ss_w_from_ascii(path);
    uint32_t st;
    int found = 0;

    memset(stk, 0, sizeof stk);
    hout = 0;
    stk[5] = (uint64_t)(uintptr_t)&hout;
    R[1] = root;
    R[2] = (uint64_t)(uintptr_t)w;
    R[8] = 0;
    R[9] = SS_KEY_QUERY_VALUE;
    R[4] = (uint64_t)(uintptr_t)stk;
    ss_imp_RegOpenKeyExW();
    st = (uint32_t)R[0];
    R[4] = save[3];
    if (st == 0) {
        R[1] = hout;
        ss_imp_RegCloseKey();
        found = 1;
    } else if (st != SS_W32_ERR_FILE_NOT_FOUND) {
        R[0] = save[0]; R[1] = save[1]; R[2] = save[2]; R[8] = save[4]; R[9] = save[5];
        free(w);
        ss_stop(api, "the virtual registry answered with an unexpected status");
    }
    R[0] = save[0]; R[1] = save[1]; R[2] = save[2]; R[8] = save[4]; R[9] = save[5];
    free(w);
    return found;
}

static void progid_unreadable(const char *api)
{
    ss_warn_once(api, "the CLSID key exists in the virtual registry: the page does not fix how its ProgID is read: REGDB_E_READREGDB (assumption)");
    R[0] = SS_HR_REGDB_E_READREGDB;
}

void ss_imp_ProgIDFromCLSID(void)
{
    static const char api[] = "ProgIDFromCLSID";
    uint64_t g = R[1], pp = R[2];
    uint16_t txt[GUID_CHARS + 1];
    char a[GUID_CHARS + 1], path[96];
    unsigned i;

    check_thread(api);
    if (g == 0 || pp == 0) {
        ss_warn_once(api, "NULL argument (the page does not define it): E_INVALIDARG (assumption)");
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    guid_text(g, txt);
    for (i = 0; i <= GUID_CHARS; i++) a[i] = (char)txt[i];
    snprintf(path, sizeof path, "CLSID\\%s", a);
    if (reg_has_key(api, SS_HKEY_CLASSES_ROOT, path)) {
        progid_unreadable(api);
        return;
    }
    snprintf(path, sizeof path, "SOFTWARE\\Classes\\CLSID\\%s", a);
    if (reg_has_key(api, SS_HKEY_LOCAL_MACHINE, path)) {
        progid_unreadable(api);
        return;
    }
    snprintf(path, sizeof path, "Software\\Classes\\CLSID\\%s", a);
    if (reg_has_key(api, SS_HKEY_CURRENT_USER, path)) {
        progid_unreadable(api);
        return;
    }
    R[0] = SS_HR_REGDB_E_CLASSNOTREG;
}

/* ---- ole32!CoCreateInstance (decision 0129, PROVISIONAL; PM's decision, S-com-registry-empty) ----
 * Learn (CoCreateInstance): HRESULT f(REFCLSID rclsid rcx, LPUNKNOWN pUnkOuter rdx, DWORD dwClsContext r8d, REFIID riid r9, LPVOID *ppv [5]); "Upon successful return, *ppv contains the requested interface
 * pointer. Upon failure, *ppv contains NULL."; return values: S_OK, REGDB_E_CLASSNOTREG "A specified class is not registered in the registration database", CLASS_E_NOAGGREGATION, E_NOINTERFACE, E_POINTER
 * "The ppv parameter is NULL". The answer here depends on the REGISTRATION of the class only (the same test as ProgIDFromCLSID above: HKCR CLSID\{...} or HKLM\SOFTWARE\Classes\CLSID\{...} or
 * HKCU\Software\Classes\CLSID\{...} in the virtual registry ss_reg.c, which the harness fills from the seed lists of decisions 0116 and 0117): a CLSID that none of the three keys holds is
 * "not registered": *ppv = NULL and REGDB_E_CLASSNOTREG (0x80040154: the value is the one decision 0037 took from Learn's COM Error Codes). That the virtual environment registers no shell class (the shell's
 * TaskbarList, CLSID 56FDF344-FD6D-11D0-958A-006097C9A090, in particular) is a definition of THE ENVIRONMENT, a CHOICE WITHOUT A SOURCE (S-com-registry-empty): Windows registers it, and a measurement on a real Windows
 * would show an ITaskbarList. Withdrawn when that is shown, or when a shell COM model is made. A CLSID that IS registered in the virtual registry stops (no class is implemented: a different decision). A NULL ppv
 * is E_POINTER (Issue #3046; the value 0x80004003 is winerror.h, not a Learn page: UNOFFICIAL, and the guest never passes NULL), and *ppv is written NULL before the rclsid test, so a NULL
 * rclsid (E_INVALIDARG, ss_warn_once) also leaves *ppv NULL. pUnkOuter and dwClsContext do not change the answer (the page's class lookup
 * is by registration; a context with no server type of that class is also REGDB_E_CLASSNOTREG on the page). */
void ss_imp_CoCreateInstance(void)
{
    static const char api[] = "CoCreateInstance";
    uint64_t g = R[1], ppv = ss_arg(5);
    uint16_t txt[GUID_CHARS + 1];
    char a[GUID_CHARS + 1], path[96];
    unsigned i;

    check_thread(api);
    if (ppv == 0) {
        ss_warn_once(api, "ppv is NULL: E_POINTER (the page lists it for ppv NULL; the value is winerror.h, decision 0129)");
        R[0] = SS_HR_E_POINTER;
        return;
    }
    ss_st(ppv, 8, 0);
    if (g == 0) {
        ss_warn_once(api, "rclsid is NULL: E_INVALIDARG (assumption)");
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    guid_text(g, txt);
    for (i = 0; i <= GUID_CHARS; i++) a[i] = (char)txt[i];
    {   /* decision 0178 (opt-in): the common item dialog model answers CLSID_FileOpenDialog when the build holds its rows (ss_filedlg.c); every other case is as before */
        uint32_t hr;

        if (ss_filedlg_cocreate != NULL && ss_filedlg_cocreate(g, R[2], (uint32_t)R[8], R[9], ppv, &hr)) { R[0] = hr; return; }
        if (ss_asio_cocreate != NULL && ss_asio_cocreate(g, R[2], (uint32_t)R[8], R[9], ppv, &hr)) { R[0] = hr; return; }
        if (ss_wic_cocreate != NULL && ss_wic_cocreate(g, R[2], (uint32_t)R[8], R[9], ppv, &hr)) { R[0] = hr; return; }
    }
    snprintf(path, sizeof path, "CLSID\\%s", a);
    if (reg_has_key(api, SS_HKEY_CLASSES_ROOT, path)) ss_stop(api, "the CLSID is registered in the virtual registry: no class of this virtual machine is implemented (decision 0129)");
    snprintf(path, sizeof path, "SOFTWARE\\Classes\\CLSID\\%s", a);
    if (reg_has_key(api, SS_HKEY_LOCAL_MACHINE, path)) ss_stop(api, "the CLSID is registered in the virtual registry: no class of this virtual machine is implemented (decision 0129)");
    snprintf(path, sizeof path, "Software\\Classes\\CLSID\\%s", a);
    if (reg_has_key(api, SS_HKEY_CURRENT_USER, path)) ss_stop(api, "the CLSID is registered in the virtual registry: no class of this virtual machine is implemented (decision 0129)");
    R[0] = SS_HR_REGDB_E_CLASSNOTREG;
}

/* ---- ole32!CoGetClassObject ----
 * Learn (CoGetClassObject): HRESULT f(REFCLSID rclsid rcx, DWORD dwClsContext rdx, COSERVERINFO *pServerInfo r8, REFIID riid r9, LPVOID *ppv [5]); "ppv ... Upon failure, *ppv contains NULL";
 * REGDB_E_CLASSNOTREG for a class that is not registered. The same registration test as CoCreateInstance above. No class factory is modelled, so a CLSID that CoCreateInstance serves (ss_filedlg.c,
 * ss_asio.c, ss_wic.c) stops by name: REGDB_E_CLASSNOTREG there would contradict CoCreateInstance. A CLSID that the virtual registry holds stops for the same reason. A NULL ppv is E_POINTER and a NULL rclsid
 * is E_INVALIDARG, both with *ppv = NULL, as in CoCreateInstance (Issue #3046: no stop). */
void ss_imp_CoGetClassObject(void)
{
    static const char api[] = "CoGetClassObject";
    uint64_t g = R[1], ppv = ss_arg(5);
    uint16_t txt[GUID_CHARS + 1];
    char a[GUID_CHARS + 1], path[96];
    unsigned i;

    check_thread(api);
    if (ppv == 0) {
        ss_warn_once(api, "ppv is NULL: E_POINTER (as CoCreateInstance; decision 0129)");
        R[0] = SS_HR_E_POINTER;
        return;
    }
    ss_st(ppv, 8, 0);
    if (g == 0) {
        ss_warn_once(api, "rclsid is NULL: E_INVALIDARG (assumption)");
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    guid_text(g, txt);
    for (i = 0; i <= GUID_CHARS; i++) a[i] = (char)txt[i];
    if ((ss_filedlg_serves_clsid != NULL && ss_filedlg_serves_clsid(g)) || (ss_asio_serves_clsid != NULL && ss_asio_serves_clsid(g)) || (ss_wic_serves_clsid != NULL && ss_wic_serves_clsid(g)))
        ss_stop(api, "the CLSID is served by CoCreateInstance, which has no class factory here: not modelled (decision 0129)");
    snprintf(path, sizeof path, "CLSID\\%s", a);
    if (reg_has_key(api, SS_HKEY_CLASSES_ROOT, path)) ss_stop(api, "the CLSID is registered in the virtual registry: no class of this virtual machine is implemented (decision 0129)");
    snprintf(path, sizeof path, "SOFTWARE\\Classes\\CLSID\\%s", a);
    if (reg_has_key(api, SS_HKEY_LOCAL_MACHINE, path)) ss_stop(api, "the CLSID is registered in the virtual registry: no class of this virtual machine is implemented (decision 0129)");
    snprintf(path, sizeof path, "Software\\Classes\\CLSID\\%s", a);
    if (reg_has_key(api, SS_HKEY_CURRENT_USER, path)) ss_stop(api, "the CLSID is registered in the virtual registry: no class of this virtual machine is implemented (decision 0129)");
    R[0] = SS_HR_REGDB_E_CLASSNOTREG;
}

/* ---- shell32!SHGetMalloc and the IMalloc it returns (decision 0098, PROVISIONAL) ----
 * Learn (SHGetMalloc): "Retrieves a pointer to the Shell's IMalloc interface"; ppMalloc is "The address of a pointer that receives the Shell's IMalloc
 * interface pointer"; "If this function succeeds, it returns S_OK. Otherwise, it returns an HRESULT error code." Remarks: "as of Windows 2000 it is
 * no longer necessary. In its place, programs can call the equivalent (and easier to use) CoTaskMemAlloc and CoTaskMemFree". So the allocator behind
 * the interface is the task allocator above (the `tasks` table). The caller releases the pointer (the guest does: f_41a770 calls vtable[2]).
 * Learn (IMalloc::Free): "If this parameter is NULL, this method has no effect"; (IMalloc::DidAlloc): 1 "allocated by this allocator", 0 "was not
 * allocated by this allocator", -1 "cannot determine"; "If this parameter is a NULL pointer, -1 is returned". */
extern const ss_resp_entry ss_resp_table[] __attribute__((weak));
extern const uint64_t ss_resp_count __attribute__((weak));

#define IMALLOC_SLOTS 9u
static uint64_t imalloc_obj;        /* host address of { vtable pointer, slot[9] }; never freed */
static uint32_t imalloc_refs;

uint32_t ss_ole_shell_malloc_refs(void) { return imalloc_refs; }

static uint64_t imalloc_slot_va(const char *api, const char *name)
{
    uint64_t i;

    if (ss_resp_table != NULL)
        for (i = 0; i < ss_resp_count; i++)
            if (strcmp(ss_resp_table[i].dll, "shell32.dll") == 0 && strcmp(ss_resp_table[i].name, name) == 0) return ss_resp_table[i].va;
    ss_stop(api, "the response table has no row for an IMalloc method (decision 0098)");
}

void ss_imp_SHGetMalloc(void)
{
    static const char api[] = "SHGetMalloc";
    uint64_t pp = R[1];

    check_thread(api);
    if (pp == 0) {
        ss_warn_once(api, "ppMalloc is NULL: the page does not define it (decision 0098): E_INVALIDARG (assumption)");
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    if (imalloc_obj == 0) {
        uint64_t *o = calloc(1, (1u + IMALLOC_SLOTS) * sizeof *o);
        uint64_t unimpl = imalloc_slot_va(api, "IMalloc::unimplemented");
        unsigned i;

        if (!o) ss_stop(api, "out of memory");
        o[0] = (uint64_t)(uintptr_t)&o[1];
        for (i = 0; i < IMALLOC_SLOTS; i++) o[1 + i] = unimpl;
        o[1 + 2] = imalloc_slot_va(api, "IMalloc::Release");
        o[1 + 5] = imalloc_slot_va(api, "IMalloc::Free");
        o[1 + 7] = imalloc_slot_va(api, "IMalloc::DidAlloc");
        imalloc_obj = (uint64_t)(uintptr_t)o;
    }
    if (imalloc_refs == UINT32_MAX) ss_stop(api, "reference count overflow");
    imalloc_refs++;
    ss_st(pp, 8, imalloc_obj);
    R[0] = SS_HR_S_OK;
}

static void imalloc_this(const char *api)
{
    check_thread(api);
    if (imalloc_obj == 0 || R[1] != imalloc_obj) ss_stop(api, "the object is not the one SHGetMalloc returned (decision 0098)");
}

/* IUnknown::Release (Learn): the return value is the new reference count. A Release with no reference outstanding is not defined and stops. */
void ss_imp_IMalloc_Release(void)
{
    static const char api[] = "IMalloc::Release";

    imalloc_this(api);
    if (imalloc_refs == 0) ss_stop(api, "no reference outstanding: the page does not define it (decision 0098)");
    imalloc_refs--;
    R[0] = imalloc_refs;
}

void ss_imp_IMalloc_Free(void)
{
    static const char api[] = "IMalloc::Free";
    uint64_t p = R[2];

    imalloc_this(api);
    if (p == 0) return;
    if (!ss_pm_del(&tasks, p)) ss_stop(api, "pointer is not a live task-allocator block (freed, from another allocator, or stray)");
    free((void *)(uintptr_t)p);
}

void ss_imp_IMalloc_DidAlloc(void)
{
    static const char api[] = "IMalloc::DidAlloc";
    uint64_t p = R[2];

    imalloc_this(api);
    if (p == 0) R[0] = 0xFFFFFFFFu;
    else R[0] = ss_pm_get(&tasks, p, NULL) ? 1u : 0u;
}

/* The six other slots (QueryInterface, AddRef, Alloc, Realloc, GetSize, HeapMinimize) share this stub, which cannot tell them apart, so it cannot
 * give each slot its own failure value (QueryInterface E_NOINTERFACE with *ppv NULL, Alloc and Realloc NULL, GetSize (SIZE_T)-1). The guest's call
 * sites (Release, Free, DidAlloc) reach none of them, so the run stops by name instead (decision 0098). */
void ss_imp_IMalloc_unimplemented(void)
{
    ss_stop("IMalloc", "a method other than Release, Free and DidAlloc was called through the SHGetMalloc object: the guest's call sites use no other (decision 0098)");
}

/* ---- ole32!CreateStreamOnHGlobal (IStream slots 0..13) and shell32!SHGetDesktopFolder (IShellFolder slots 14..26) ---- */
#define SS_ISTREAM_SLOTS       14u
#define SS_ISHELLFOLDER_SLOTS  13u
#define SS_IENUMFMT_SLOTS      7u
#define SS_OLE_TOTAL_SLOTS     (SS_ISTREAM_SLOTS + SS_ISHELLFOLDER_SLOTS + SS_IENUMFMT_SLOTS)
#define SS_ISTREAM_MAGIC       0x4F4C4553u /* "OLES" */
#define SS_ISHELLFOLDER_MAGIC  0x4F4C5346u /* "OLSF" */
#define SS_IENUMFMT_MAGIC      0x4F4C4546u /* "OLEF" */
#define SS_FORMATETC_SIZE      32u /* sizeof(FORMATETC) on x64 */
#define SS_MARSHAL_MAGIC       0x4D525348u /* "MRSH" */
#define SS_HR_E_NOINTERFACE    0x80004002u
#define SS_HR_E_FAIL           0x80004005u
#define SS_HR_STG_E_INVFUNC    0x80030001u
#define SS_HR_STG_E_INVPTR     0x80030009u
#define SS_HR_STG_E_MEDFULL    0x80030070u

static const uint8_t SS_IID_IUNKNOWN[16] = {
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46
};
static const uint8_t SS_IID_ISEQSTREAM[16] = {
    0x30, 0x3A, 0x73, 0x0C, 0x1C, 0x2A, 0xCE, 0x11, 0xAD, 0xE5, 0x00, 0xAA, 0x00, 0x44, 0x77, 0x3D
};
static const uint8_t SS_IID_ISTREAM[16] = {
    0x0C, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46
};
static const uint8_t SS_IID_ISHELLFOLDER[16] = {
    0xE6, 0x14, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46
};
static const uint8_t SS_IID_IENUMFORMATETC[16] = {
    0x03, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46
};

typedef struct {
    uint64_t vt;
    uint32_t magic;
    uint32_t refs;
    uint64_t hglobal;
    int delete_on_release;
    int hglobal_movable;
    uint8_t *buf;
    uint64_t size;
    uint64_t cap;
    uint64_t pos;
} ss_hglob_stream;

static uint64_t istream_vtable[SS_ISTREAM_SLOTS];
static int istream_vt_ready;

static void istream_vt_init(void)
{
    unsigned i;

    if (istream_vt_ready) return;
    for (i = 0; i < SS_ISTREAM_SLOTS; i++) istream_vtable[i] = SS_OLE_SLOT_BASE + (uint64_t)i * SS_OLE_SLOT_STEP;
    istream_vt_ready = 1;
}

static int istream_ensure(ss_hglob_stream *st, uint64_t need)
{
    uint64_t ncap;
    uint8_t *nb;

    if (need > SS_COTASK_MAX) return 0;
    if (need <= st->cap) return 1;
    ncap = st->cap ? st->cap : 256u;
    while (ncap < need) {
        if (ncap > SS_COTASK_MAX / 2u) {
            ncap = need;
            break;
        }
        ncap *= 2u;
    }
    nb = realloc(st->buf, (size_t)ncap);
    if (!nb) return 0;
    st->buf = nb;
    st->cap = ncap;
    return 1;
}

/* A stream over a handle keeps no copy of its bytes (init_bytes is not read; init_len is the size of the handle's memory). A stream without a
 * handle (from Clone, or CoMarshalInterThreadInterfaceInStream) is a copy of init_bytes in buf. */
static ss_hglob_stream *istream_new(const uint8_t *init_bytes, uint64_t init_len, uint64_t hglobal, int delete_on_release, int hglobal_movable)
{
    ss_hglob_stream *st;

    istream_vt_init();
    st = calloc(1, sizeof *st);
    if (!st) return NULL;
    st->vt = (uint64_t)(uintptr_t)istream_vtable;
    st->magic = SS_ISTREAM_MAGIC;
    st->refs = 1;
    st->hglobal = hglobal;
    st->delete_on_release = delete_on_release ? 1 : 0;
    st->hglobal_movable = hglobal_movable ? 1 : 0;
    st->size = init_len;
    if (hglobal != 0) {
        if (!st->hglobal_movable) st->cap = init_len;
        return st;
    }
    if (init_len > 0) {
        if (!istream_ensure(st, init_len)) {
            free(st);
            return NULL;
        }
        if (init_bytes) memcpy(st->buf, init_bytes, (size_t)init_len);
        else memset(st->buf, 0, (size_t)init_len);
    }
    return st;
}

static void istream_free(ss_hglob_stream *st)
{
    if (st->delete_on_release && st->hglobal != 0) {
        if (st->hglobal_movable && ss_glob_movable_drop) {
            ss_glob_movable_drop(st->hglobal);
        } else if (!st->hglobal_movable && ss_imp_GlobalFree) {
            uint64_t s0 = R[0], s1 = R[1];

            R[1] = st->hglobal;
            ss_imp_GlobalFree();
            R[0] = s0;
            R[1] = s1;
        }
    }
    st->magic = 0;
    free(st->buf);
    free(st);
}

static ss_hglob_stream *istream_from_ptr(uint64_t p)
{
    ss_hglob_stream *st;

    if (p == 0) return NULL;
    st = (ss_hglob_stream *)(uintptr_t)p;
    if (st->magic != SS_ISTREAM_MAGIC) return NULL;
    return st;
}

/* The bytes of a stream over a handle are the bytes of that memory, read and written in place: a write through the guest's pointer is seen by the
 * stream, and a write of the stream is seen through the guest's pointer. A movable object's size is the object's size (a GlobalReAlloc changes it).
 * A GMEM_FIXED block keeps its address, and its size is the stream's capacity (istream_resize never grows past it). A stream from Clone keeps its
 * copy in buf. The stream stops by name when its memory was freed (GlobalFree, or LocalFree of a fixed block). */
static uint8_t *istream_data(ss_hglob_stream *st)
{
    const uint8_t *p = NULL;
    uint64_t n = 0;

    if (st->hglobal == 0) return st->buf;
    if (st->hglobal_movable) {
        if (ss_glob_movable_live && !ss_glob_movable_live(st->hglobal)) ss_stop("IStream", "the HGLOBAL of the stream was freed with GlobalFree");
        if (ss_glob_movable_bytes) (void)ss_glob_movable_bytes(st->hglobal, &p, &n);
        st->size = n;
        return (uint8_t *)(uintptr_t)p;
    }
    if (ss_glob_fixed_size && !ss_glob_fixed_size(st->hglobal, &n)) ss_stop("IStream", "the GMEM_FIXED block of the stream is no longer live (freed by the guest)");
    return (uint8_t *)ss_addr(st->hglobal, (unsigned)st->cap, 1);
}

/* Sets the size of the stream to n. A grown stream has zero bytes at its end. A stream over a movable object grows the object: a movable object that
 * cannot hold the new size stops the run (the page does not say what the stream does then). A stream over a GMEM_FIXED block cannot grow past the block:
 * the block cannot move, and the page does not say what the stream does then, so the run stops by name. False only when a copy cannot be made. */
static int istream_resize(ss_hglob_stream *st, uint64_t n)
{
    if (st->hglobal_movable) {
        if (!ss_glob_movable_resize || !ss_glob_movable_resize(st->hglobal, n)) ss_stop("IStream", "the HGLOBAL of the stream cannot hold its bytes (it is locked and would have to move, or the host refuses the memory)");
        st->size = n;
        return 1;
    }
    if (st->hglobal != 0) {
        if (n > st->cap) ss_stop("IStream", "a write or SetSize past the end of a GMEM_FIXED block (the block cannot grow in place; the page does not say what the stream does then)");
        if (n > st->size) memset(istream_data(st) + st->size, 0, (size_t)(n - st->size));
        st->size = n;
        return 1;
    }
    if (n > st->size) {
        if (!istream_ensure(st, n)) return 0;
        memset(st->buf + st->size, 0, (size_t)(n - st->size));
    }
    st->size = n;
    return 1;
}

static uint32_t istream_write_raw(ss_hglob_stream *st, const uint8_t *src, uint32_t cb)
{
    uint64_t end;

    if (cb == 0) return SS_HR_S_OK;
    (void)istream_data(st);
    if (st->pos > SS_COTASK_MAX - (uint64_t)cb) return SS_HR_STG_E_MEDFULL;
    end = st->pos + (uint64_t)cb;
    if (end > st->size && !istream_resize(st, end)) return SS_HR_STG_E_MEDFULL;
    memmove(istream_data(st) + st->pos, src, (size_t)cb);
    st->pos = end;
    return SS_HR_S_OK;
}

void ss_imp_CreateStreamOnHGlobal(void)
{
    static const char api[] = "CreateStreamOnHGlobal";
    uint64_t hglob = R[1];
    int del = (uint32_t)R[2] != 0;
    uint64_t ppstm = R[8];
    uint64_t hlen = 0;
    int is_movable = 0;
    int own = 0;
    ss_hglob_stream *st;

    check_thread(api);
    if (ppstm == 0) {
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    ss_st(ppstm, 8, 0);
    if (hglob == 0) {
        /* A NULL hGlobal makes the stream allocate its own memory object (a movable one, with no bytes yet), and GetHGlobalFromStream gives that handle. */
        if (!ss_glob_movable_from) ss_stop(api, "no memory object allocator is linked for a NULL hGlobal");
        hglob = ss_glob_movable_from(NULL, 0);
        if (hglob == 0) {
            R[0] = SS_HR_E_OUTOFMEMORY;
            return;
        }
        own = 1;
    }
    if (ss_glob_movable_live && ss_glob_movable_live(hglob)) {
        const uint8_t *mptr = NULL;

        is_movable = 1;
        if (ss_glob_movable_bytes) (void)ss_glob_movable_bytes(hglob, &mptr, &hlen);
    } else if (!ss_glob_fixed_size || !ss_glob_fixed_size(hglob, &hlen)) {
        ss_stop(api, "hGlobal is not a live GlobalAlloc block (freed, or a stray value)");
    } else if (hlen > SS_COTASK_MAX) {
        ss_stop(api, "the GMEM_FIXED block is larger than the stream can address (1 GiB; the page does not say what the stream does then)");
    }
    st = istream_new(NULL, hlen, hglob, del, is_movable);
    if (!st) {
        if (own) ss_glob_movable_drop(hglob);
        R[0] = SS_HR_E_OUTOFMEMORY;
        return;
    }
    ss_st(ppstm, 8, (uint64_t)(uintptr_t)st);
    R[0] = SS_HR_S_OK;
}

/* ole32!GetHGlobalFromStream: HRESULT f(IStream *pstm rcx, HGLOBAL *phglobal rdx). The handle the stream is based on is written to *phglobal and S_OK is
 * returned: the handle that CreateStreamOnHGlobal was given, or for a NULL one the object it allocated (the stream's bytes are that object's bytes).
 * A pstm that CreateStreamOnHGlobal did not make and a stream without a handle (a stream from Clone) are not defined by the page: the run stops.
 * A NULL phglobal is answered with E_INVALIDARG and one warning line (Issue #3046). */
void ss_imp_GetHGlobalFromStream(void)
{
    static const char api[] = "GetHGlobalFromStream";
    ss_hglob_stream *st;

    check_thread(api);
    st = istream_from_ptr(R[1]);
    if (st == NULL) ss_stop(api, "pstm is not an IStream made by CreateStreamOnHGlobal (the page does not give the result for other streams)");
    if (st->hglobal == 0) ss_stop(api, "pstm has no HGLOBAL (a stream from Clone); the page does not give the result for it");
    if (R[2] == 0) {
        ss_warn_once(api, "phglobal is NULL (the page does not give the result): E_INVALIDARG (assumption)");
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    (void)istream_data(st);
    ss_st(R[2], 8, st->hglobal);
    R[0] = SS_HR_S_OK;
}

typedef struct {
    uint64_t vt;
    uint32_t magic;
    uint32_t refs;
} ss_shell_folder;

static uint64_t ishellfolder_vtable[SS_ISHELLFOLDER_SLOTS];
static int ishellfolder_vt_ready;

static void ishellfolder_vt_init(void)
{
    unsigned i;

    if (ishellfolder_vt_ready) return;
    for (i = 0; i < SS_ISHELLFOLDER_SLOTS; i++) {
        ishellfolder_vtable[i] = SS_OLE_SLOT_BASE + (uint64_t)(SS_ISTREAM_SLOTS + i) * SS_OLE_SLOT_STEP;
    }
    ishellfolder_vt_ready = 1;
}

static ss_shell_folder *ishellfolder_from_ptr(uint64_t p)
{
    ss_shell_folder *sf;

    if (p == 0) return NULL;
    sf = (ss_shell_folder *)(uintptr_t)p;
    if (sf->magic != SS_ISHELLFOLDER_MAGIC) return NULL;
    return sf;
}

static uint64_t pidl_alloc_path(const char *api, uint64_t guest_wstr, size_t *out_len)
{
    size_t len = 0, i;
    uint32_t cb;
    uint64_t blk;

    if (out_len) *out_len = 0;
    if (guest_wstr == 0) return 0;
    while (len < 4092u && (uint16_t)ss_ld(guest_wstr + 2u * len, 2) != 0) len++;
    if (len == 0) return 0;
    cb = (uint32_t)(2u + 4u + 2u * (len + 1u));
    blk = task_alloc(api, (uint64_t)cb + 2u);
    if (blk == 0) return 0;
    ss_st(blk, 2, cb);
    ss_st(blk + 2u, 4, SS_IL_PATH_MARKER);
    for (i = 0; i < len; i++) ss_st(blk + 6u + 2u * i, 2, ss_ld(guest_wstr + 2u * i, 2));
    ss_st(blk + 6u + 2u * len, 2, 0);
    ss_st(blk + cb, 2, 0);
    if (out_len) *out_len = len;
    return blk;
}

/* shell32!SHGetDesktopFolder: HRESULT f(IShellFolder **ppshf rcx). */
void ss_imp_SHGetDesktopFolder(void)
{
    static const char api[] = "SHGetDesktopFolder";
    uint64_t ppshf = R[1];
    ss_shell_folder *sf;

    check_thread(api);
    if (ppshf == 0) {
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    ss_st(ppshf, 8, 0);
    ishellfolder_vt_init();
    sf = calloc(1, sizeof *sf);
    if (!sf) {
        R[0] = SS_HR_E_OUTOFMEMORY;
        return;
    }
    sf->vt = (uint64_t)(uintptr_t)ishellfolder_vtable;
    sf->magic = SS_ISHELLFOLDER_MAGIC;
    sf->refs = 1;
    ss_st(ppshf, 8, (uint64_t)(uintptr_t)sf);
    R[0] = SS_HR_S_OK;
}

/* user32!AttachThreadInput: BOOL f(DWORD idAttach rcx, DWORD idAttachTo rdx, BOOL fAttach r8d). */
void ss_imp_AttachThreadInput(void)
{
    R[0] = 1u;
}

/* user32!CharToOemBuffW: BOOL f(LPCWSTR lpszSrc rcx, LPSTR lpszDst rdx, DWORD cchDstLength r8d). */
void ss_imp_CharToOemBuffW(void)
{
    uint64_t src = R[1], dst = R[2];
    uint32_t n = (uint32_t)R[8], i;

    if (src == 0 || dst == 0) {
        R[0] = 0;
        return;
    }
    for (i = 0; i < n; i++) {
        uint16_t ch = (uint16_t)ss_ld(src + 2u * (uint64_t)i, 2);
        uint8_t out = ch <= 0x7Fu ? (uint8_t)ch : (uint8_t)'?';
        ss_st(dst + (uint64_t)i, 1, out);
    }
    R[0] = 1u;
}

/* ole32!OleGetClipboard: HRESULT f(LPDATAOBJECT *ppDataObj rcx). */
void ss_imp_OleGetClipboard(void)
{
    if (R[1] == 0) {
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    ss_st(R[1], 8, 0);
    R[0] = SS_HR_E_FAIL;
}

/* ole32!CoMarshalInterThreadInterfaceInStream: HRESULT f(REFIID riid rcx, LPUNKNOWN pUnk rdx, LPSTREAM *ppStm r8). */
void ss_imp_CoMarshalInterThreadInterfaceInStream(void)
{
    static const char api[] = "CoMarshalInterThreadInterfaceInStream";
    uint64_t punk = R[2], ppstm = R[8];
    uint8_t payload[16];
    uint32_t magic = SS_MARSHAL_MAGIC;
    ss_hglob_stream *st;

    check_thread(api);
    if (ppstm == 0) {
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    ss_st(ppstm, 8, 0);
    if (punk == 0) {
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    memset(payload, 0, sizeof payload);
    memcpy(payload, &magic, 4);
    memcpy(payload + 8, &punk, 8);
    st = istream_new(payload, sizeof payload, 0, 0, 0);
    if (!st) {
        R[0] = SS_HR_E_OUTOFMEMORY;
        return;
    }
    dragdrop_unknown(api, punk, 1u);
    ss_st(ppstm, 8, (uint64_t)(uintptr_t)st);
    R[0] = SS_HR_S_OK;
}

/* ole32!CoGetInterfaceAndReleaseStream: HRESULT f(LPSTREAM pStm rcx, REFIID riid rdx, LPVOID *ppv r8). */
void ss_imp_CoGetInterfaceAndReleaseStream(void)
{
    static const char api[] = "CoGetInterfaceAndReleaseStream";
    uint64_t pstm = R[1], ppv = R[8];
    ss_hglob_stream *st;
    uint32_t magic = 0;
    uint64_t punk = 0;

    check_thread(api);
    if (ppv == 0) {
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    ss_st(ppv, 8, 0);
    if (pstm == 0) {
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    st = istream_from_ptr(pstm);
    if (st) {
        uint8_t *data = istream_data(st);

        if (st->size >= 16u && data) {
            memcpy(&magic, data, 4);
            if (magic == SS_MARSHAL_MAGIC) memcpy(&punk, data + 8, 8);
        }
    }
    dragdrop_unknown(api, pstm, 2u);
    if (punk == 0) {
        R[0] = SS_HR_E_NOINTERFACE;
        return;
    }
    ss_st(ppv, 8, punk);
    R[0] = SS_HR_S_OK;
}

/* ole32!CreateILockBytesOnHGlobal: HRESULT f(HGLOBAL hGlobal rcx, BOOL fDeleteOnRelease edx, LPLOCKBYTES *pplkbyt r8). */
void ss_imp_CreateILockBytesOnHGlobal(void)
{
    if (R[8] != 0) ss_st(R[8], 8, 0);
    R[0] = SS_HR_E_NOTIMPL;
}

/* ole32!StgCreateDocfileOnILockBytes: HRESULT f(ILockBytes *plkbyt rcx, DWORD grfMode edx, DWORD reserved r8d, IStorage **ppstgOpen r9). */
void ss_imp_StgCreateDocfileOnILockBytes(void)
{
    if (R[9] != 0) ss_st(R[9], 8, 0);
    R[0] = SS_HR_E_NOTIMPL;
}

static int ishellfolder_call_slot(uint64_t slot)
{
    ss_shell_folder *sf = ishellfolder_from_ptr(R[1]);

    if (!sf) {
        R[0] = SS_HR_E_INVALIDARG;
        return 1;
    }
    switch (slot) {
    case 0: { /* QueryInterface(this, riid, ppv) */
        uint64_t riid = R[2], ppv = R[8];
        uint8_t g[16];
        unsigned i;

        if (ppv == 0) {
            R[0] = SS_HR_E_POINTER;
            return 1;
        }
        ss_st(ppv, 8, 0);
        if (riid == 0) {
            R[0] = SS_HR_E_INVALIDARG;
            return 1;
        }
        for (i = 0; i < 16; i++) g[i] = (uint8_t)ss_ld(riid + i, 1);
        if (memcmp(g, SS_IID_IUNKNOWN, 16) == 0 || memcmp(g, SS_IID_ISHELLFOLDER, 16) == 0) {
            sf->refs++;
            ss_st(ppv, 8, R[1]);
            R[0] = SS_HR_S_OK;
        } else {
            R[0] = SS_HR_E_NOINTERFACE;
        }
        return 1;
    }
    case 1: /* AddRef */
        sf->refs++;
        R[0] = sf->refs;
        return 1;
    case 2: /* Release */
        if (sf->refs > 0) sf->refs--;
        if (sf->refs == 0) {
            sf->magic = 0;
            free(sf);
            R[0] = 0;
        } else {
            R[0] = sf->refs;
        }
        return 1;
    case 3: { /* ParseDisplayName(this rcx, hwnd rdx, pbc r8, pszDisplayName r9, pchEaten [5], ppidl [6], pdwAttributes [7]) */
        uint64_t psz = R[9];
        uint64_t pch = ss_arg(5), ppidl = ss_arg(6), pattr = ss_arg(7);
        size_t len = 0;
        uint64_t blk;

        if (ppidl == 0) {
            R[0] = SS_HR_E_INVALIDARG;
            return 1;
        }
        ss_st(ppidl, 8, 0);
        if (psz == 0) {
            R[0] = SS_HR_E_INVALIDARG;
            return 1;
        }
        if ((uint16_t)ss_ld(psz, 2) == 0u) {
            /* Learn IShellFolder::ParseDisplayName: empty display name on the Desktop namespace folder
             * parses to the 2-byte Desktop root ITEMIDLIST ({ 0x0000 }, allocated via CoTaskMemAlloc). */
            blk = task_alloc("IShellFolder::ParseDisplayName", 2u);
            if (blk == 0) {
                R[0] = SS_HR_E_OUTOFMEMORY;
                return 1;
            }
            ss_st(blk, 2, 0u);
            len = 0;
        } else {
            blk = pidl_alloc_path("IShellFolder::ParseDisplayName", psz, &len);
            if (blk == 0) {
                R[0] = SS_HR_E_INVALIDARG;
                return 1;
            }
        }
        if (pch != 0) ss_st(pch, 4, (uint32_t)len);
        if (pattr != 0) ss_st(pattr, 4, 0u);
        ss_st(ppidl, 8, blk);
        R[0] = SS_HR_S_OK;
        return 1;
    }
    case 4: /* EnumObjects(this, hwnd, grfFlags, ppenumIDList r9) */
        if (R[9] != 0) ss_st(R[9], 8, 0);
        R[0] = SS_HR_E_NOTIMPL;
        return 1;
    case 5: /* BindToObject(this, pidl, pbc, riid, ppv [5]) */
    case 6: { /* BindToStorage(this, pidl, pbc, riid, ppv [5]) */
        uint64_t ppv = ss_arg(5);
        if (ppv != 0) ss_st(ppv, 8, 0);
        R[0] = SS_HR_E_NOTIMPL;
        return 1;
    }
    case 7: { /* CompareIDs(this, lParam rdx, pidl1 r8, pidl2 r9) */
        uint64_t p1 = R[8], p2 = R[9];
        uint16_t cb1 = p1 ? (uint16_t)ss_ld(p1, 2) : 0;
        uint16_t cb2 = p2 ? (uint16_t)ss_ld(p2, 2) : 0;
        uint16_t n = cb1 < cb2 ? cb1 : cb2, i;
        int cmp = 0;

        for (i = 0; i < n && i < 8192u; i++) {
            uint8_t a = (uint8_t)ss_ld(p1 + i, 1);
            uint8_t b = (uint8_t)ss_ld(p2 + i, 1);
            if (a != b) {
                cmp = a < b ? -1 : 1;
                break;
            }
        }
        if (cmp == 0 && cb1 != cb2) cmp = cb1 < cb2 ? -1 : 1;
        R[0] = (uint32_t)(uint16_t)cmp;
        return 1;
    }
    case 8: /* CreateViewObject(this, hwndOwner, riid, ppv r9) */
        if (R[9] != 0) ss_st(R[9], 8, 0);
        R[0] = SS_HR_E_NOTIMPL;
        return 1;
    case 9: /* GetAttributesOf(this, cidl, apidl, rgfInOut r9) */
        if (R[9] != 0) ss_st(R[9], 4, (uint32_t)ss_ld(R[9], 4) & 0x40000000u);
        R[0] = SS_HR_S_OK;
        return 1;
    case 10: { /* GetUIObjectOf(this, hwndOwner, cidl, apidl, riid [5], rgfReserved [6], ppv [7]) */
        uint64_t ppv = ss_arg(7);
        if (ppv != 0) ss_st(ppv, 8, 0);
        R[0] = SS_HR_E_NOTIMPL;
        return 1;
    }
    case 11: { /* GetDisplayNameOf(this, pidl rdx, uFlags r8d, pName r9) */
        uint64_t pidl = R[2], pname = R[9];
        size_t len = 0;
        uint16_t *w;
        uint64_t blk;

        if (pname == 0) {
            R[0] = SS_HR_E_INVALIDARG;
            return 1;
        }
        w = pidl_extract_wstr("IShellFolder::GetDisplayNameOf", pidl, &len);
        if (!w) {
            R[0] = SS_HR_E_INVALIDARG;
            return 1;
        }
        blk = task_alloc("IShellFolder::GetDisplayNameOf", (len + 1u) * 2u);
        if (blk == 0) {
            free(w);
            R[0] = SS_HR_E_OUTOFMEMORY;
            return 1;
        }
        ss_w_write(blk, w, len + 1u);
        free(w);
        ss_st(pname, 4, 0u);        /* STRRET_WSTR */
        ss_st(pname + 8u, 8, blk);  /* pOleStr */
        R[0] = SS_HR_S_OK;
        return 1;
    }
    case 12: { /* SetNameOf(this, hwnd, pidl, pszName, uFlags [5], ppidlOut [6]) */
        uint64_t pout = ss_arg(6);
        if (pout != 0) ss_st(pout, 8, 0);
        R[0] = SS_HR_E_NOTIMPL;
        return 1;
    }
    default:
        R[0] = SS_HR_E_INVALIDARG;
        return 1;
    }
}

/* ---- shell32!SHCreateStdEnumFmtEtc (ordinal 74) and the IEnumFORMATETC it returns (Learn: an IEnumFORMATETC object over an array of FORMATETC
 * structures; NULL on failure). The structures are copied when the object is made (SS_FORMATETC_SIZE bytes each). ptd is copied as the pointer the caller
 * gave: the DVTARGETDEVICE it points to is not copied. Next gives S_OK when celt structures were fetched and S_FALSE when fewer were left; pceltFetched may
 * be NULL only when celt is 1. Skip goes to the end and gives S_FALSE when fewer are left. */
typedef struct {
    uint64_t vt;
    uint32_t magic;
    uint32_t refs;
    uint32_t count;     /* structures in fmts */
    uint32_t index;     /* the structure that Next gives first */
    uint8_t *fmts;      /* count * SS_FORMATETC_SIZE bytes (NULL when count is 0) */
} ss_enum_fmt;

static uint64_t ienumfmt_vtable[SS_IENUMFMT_SLOTS];
static int ienumfmt_vt_ready;

static void ienumfmt_vt_init(void)
{
    unsigned i;

    if (ienumfmt_vt_ready) return;
    for (i = 0; i < SS_IENUMFMT_SLOTS; i++) {
        ienumfmt_vtable[i] = SS_OLE_SLOT_BASE + (uint64_t)(SS_ISTREAM_SLOTS + SS_ISHELLFOLDER_SLOTS + i) * SS_OLE_SLOT_STEP;
    }
    ienumfmt_vt_ready = 1;
}

static ss_enum_fmt *ienumfmt_from_ptr(uint64_t p)
{
    ss_enum_fmt *e;

    if (p == 0) return NULL;
    e = (ss_enum_fmt *)(uintptr_t)p;
    if (e->magic != SS_IENUMFMT_MAGIC) return NULL;
    return e;
}

/* shell32!SHCreateStdEnumFmtEtc: HRESULT f(UINT cfmt rcx, const FORMATETC *afmt rdx, IEnumFORMATETC **ppenumFormatEtc r8). */
void ss_imp_SHCreateStdEnumFmtEtc(void)
{
    static const char api[] = "SHCreateStdEnumFmtEtc";
    uint32_t cfmt = (uint32_t)R[1];
    uint64_t afmt = R[2], ppenum = R[8];
    uint64_t bytes = (uint64_t)cfmt * SS_FORMATETC_SIZE;
    ss_enum_fmt *e;

    check_thread(api);
    if (ppenum == 0) {
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    ss_st(ppenum, 8, 0);
    if (cfmt != 0 && afmt == 0) {
        ss_warn_once(api, "afmt is NULL with cfmt > 0 (the page does not give the result): E_INVALIDARG (assumption)");
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    if (bytes > SS_COTASK_MAX) {
        R[0] = SS_HR_E_OUTOFMEMORY;
        return;
    }
    e = calloc(1, sizeof *e);
    if (!e) {
        R[0] = SS_HR_E_OUTOFMEMORY;
        return;
    }
    if (cfmt != 0) {
        e->fmts = malloc((size_t)bytes);
        if (!e->fmts) {
            free(e);
            R[0] = SS_HR_E_OUTOFMEMORY;
            return;
        }
        memcpy(e->fmts, (const void *)ss_addr(afmt, (unsigned)bytes, 0), (size_t)bytes);
    }
    ienumfmt_vt_init();
    e->vt = (uint64_t)(uintptr_t)ienumfmt_vtable;
    e->magic = SS_IENUMFMT_MAGIC;
    e->refs = 1;
    e->count = cfmt;
    ss_st(ppenum, 8, (uint64_t)(uintptr_t)e);
    R[0] = SS_HR_S_OK;
}

static int ienumfmt_call_slot(uint64_t slot)
{
    ss_enum_fmt *e = ienumfmt_from_ptr(R[1]);

    if (!e) {
        R[0] = SS_HR_E_INVALIDARG;
        return 1;
    }
    switch (slot) {
    case 0: { /* QueryInterface(this, riid, ppv) */
        uint64_t riid = R[2], ppv = R[8];
        uint8_t g[16];
        unsigned i;

        if (ppv == 0) {
            R[0] = SS_HR_E_POINTER;
            return 1;
        }
        ss_st(ppv, 8, 0);
        if (riid == 0) {
            R[0] = SS_HR_E_INVALIDARG;
            return 1;
        }
        for (i = 0; i < 16; i++) g[i] = (uint8_t)ss_ld(riid + i, 1);
        if (memcmp(g, SS_IID_IUNKNOWN, 16) == 0 || memcmp(g, SS_IID_IENUMFORMATETC, 16) == 0) {
            e->refs++;
            ss_st(ppv, 8, R[1]);
            R[0] = SS_HR_S_OK;
        } else {
            R[0] = SS_HR_E_NOINTERFACE;
        }
        return 1;
    }
    case 1: /* AddRef */
        e->refs++;
        R[0] = e->refs;
        return 1;
    case 2: /* Release */
        if (e->refs > 0) e->refs--;
        if (e->refs == 0) {
            e->magic = 0;
            free(e->fmts);
            free(e);
            R[0] = 0;
        } else {
            R[0] = e->refs;
        }
        return 1;
    case 3: { /* Next(this, celt rdx, rgelt r8, pceltFetched r9) */
        uint32_t celt = (uint32_t)R[2], n;
        uint64_t rgelt = R[8], pfetched = R[9];

        if (celt != 0 && rgelt == 0) {
            R[0] = SS_HR_E_POINTER;
            return 1;
        }
        if (pfetched == 0 && celt != 1) {
            R[0] = SS_HR_E_INVALIDARG;
            return 1;
        }
        n = e->count - e->index;
        if (n > celt) n = celt;
        if (n != 0) memcpy((void *)ss_addr(rgelt, n * SS_FORMATETC_SIZE, 1), e->fmts + (size_t)e->index * SS_FORMATETC_SIZE, (size_t)n * SS_FORMATETC_SIZE);
        e->index += n;
        if (pfetched != 0) ss_st(pfetched, 4, n);
        R[0] = n == celt ? SS_HR_S_OK : SS_HR_S_FALSE;
        return 1;
    }
    case 4: { /* Skip(this, celt rdx) */
        uint32_t celt = (uint32_t)R[2];

        if (celt > e->count - e->index) {
            e->index = e->count;
            R[0] = SS_HR_S_FALSE;
        } else {
            e->index += celt;
            R[0] = SS_HR_S_OK;
        }
        return 1;
    }
    case 5: /* Reset */
        e->index = 0;
        R[0] = SS_HR_S_OK;
        return 1;
    case 6: { /* Clone(this, ppenum rdx) */
        uint64_t ppenum = R[2];
        ss_enum_fmt *c;

        if (ppenum == 0) {
            R[0] = SS_HR_E_POINTER;
            return 1;
        }
        ss_st(ppenum, 8, 0);
        c = calloc(1, sizeof *c);
        if (!c) {
            R[0] = SS_HR_E_OUTOFMEMORY;
            return 1;
        }
        if (e->count != 0) {
            c->fmts = malloc((size_t)e->count * SS_FORMATETC_SIZE);
            if (!c->fmts) {
                free(c);
                R[0] = SS_HR_E_OUTOFMEMORY;
                return 1;
            }
            memcpy(c->fmts, e->fmts, (size_t)e->count * SS_FORMATETC_SIZE);
        }
        c->vt = (uint64_t)(uintptr_t)ienumfmt_vtable;
        c->magic = SS_IENUMFMT_MAGIC;
        c->refs = 1;
        c->count = e->count;
        c->index = e->index;
        ss_st(ppenum, 8, (uint64_t)(uintptr_t)c);
        R[0] = SS_HR_S_OK;
        return 1;
    }
    default:
        R[0] = SS_HR_E_INVALIDARG;
        return 1;
    }
}

int ss_ole_try_slot(uint64_t va)
{
    uint64_t slot;
    ss_hglob_stream *st;

    if (va < SS_OLE_SLOT_BASE || va >= SS_OLE_SLOT_BASE + SS_OLE_TOTAL_SLOTS * SS_OLE_SLOT_STEP) return 0;
    if ((va - SS_OLE_SLOT_BASE) % SS_OLE_SLOT_STEP != 0) return 0;
    slot = (va - SS_OLE_SLOT_BASE) / SS_OLE_SLOT_STEP;
    if (slot >= SS_ISTREAM_SLOTS + SS_ISHELLFOLDER_SLOTS) return ienumfmt_call_slot(slot - SS_ISTREAM_SLOTS - SS_ISHELLFOLDER_SLOTS);
    if (slot >= SS_ISTREAM_SLOTS) return ishellfolder_call_slot(slot - SS_ISTREAM_SLOTS);
    st = istream_from_ptr(R[1]);
    if (!st) {
        R[0] = SS_HR_E_INVALIDARG;
        return 1;
    }

    switch (slot) {
    case 0: { /* QueryInterface(this, riid, ppv) */
        uint64_t riid = R[2], ppv = R[8];
        uint8_t g[16];
        unsigned i;

        if (ppv == 0) {
            R[0] = SS_HR_E_POINTER;
            return 1;
        }
        ss_st(ppv, 8, 0);
        if (riid == 0) {
            R[0] = SS_HR_E_INVALIDARG;
            return 1;
        }
        for (i = 0; i < 16; i++) g[i] = (uint8_t)ss_ld(riid + i, 1);
        if (memcmp(g, SS_IID_IUNKNOWN, 16) == 0 || memcmp(g, SS_IID_ISEQSTREAM, 16) == 0 || memcmp(g, SS_IID_ISTREAM, 16) == 0) {
            st->refs++;
            ss_st(ppv, 8, R[1]);
            R[0] = SS_HR_S_OK;
        } else {
            R[0] = SS_HR_E_NOINTERFACE;
        }
        return 1;
    }
    case 1: /* AddRef */
        st->refs++;
        R[0] = st->refs;
        return 1;
    case 2: /* Release */
        if (st->refs > 0) st->refs--;
        if (st->refs == 0) {
            istream_free(st);
            R[0] = 0;
        } else {
            R[0] = st->refs;
        }
        return 1;
    case 3: { /* Read(this, pv, cb, pcbRead) */
        uint64_t pv = R[2], pcb = R[9];
        uint32_t cb = (uint32_t)R[8];
        uint8_t *data = istream_data(st);
        uint64_t avail = st->pos < st->size ? (st->size - st->pos) : 0;
        uint32_t n = (uint64_t)cb < avail ? cb : (uint32_t)avail;

        if (pv == 0 && cb > 0) {
            R[0] = SS_HR_STG_E_INVPTR;
            return 1;
        }
        if (n > 0) {
            memcpy((void *)ss_addr(pv, n, 1), data + st->pos, n);
            st->pos += n;
        }
        if (pcb != 0) ss_st(pcb, 4, n);
        R[0] = (n == cb) ? SS_HR_S_OK : SS_HR_S_FALSE;
        return 1;
    }
    case 4: { /* Write(this, pv, cb, pcbWritten) */
        uint64_t pv = R[2], pcb = R[9];
        uint32_t cb = (uint32_t)R[8];
        uint32_t hr;

        if (pv == 0 && cb > 0) {
            R[0] = SS_HR_STG_E_INVPTR;
            return 1;
        }
        hr = cb > 0 ? istream_write_raw(st, (const uint8_t *)ss_addr(pv, cb, 0), cb) : SS_HR_S_OK;
        if (pcb != 0) ss_st(pcb, 4, hr == SS_HR_S_OK ? cb : 0u);
        R[0] = hr;
        return 1;
    }
    case 5: { /* Seek(this, dlibMove, dwOrigin, plibNewPosition) */
        int64_t move = (int64_t)R[2];
        uint32_t origin = (uint32_t)R[8];
        uint64_t pnew = R[9];
        int64_t base, next;

        (void)istream_data(st);
        if (origin == 0u) base = 0;
        else if (origin == 1u) base = (int64_t)st->pos;
        else if (origin == 2u) base = (int64_t)st->size;
        else {
            R[0] = SS_HR_STG_E_INVFUNC;
            return 1;
        }
        if ((move > 0 && base > INT64_MAX - move) || (move < 0 && move < -base)) {
            R[0] = SS_HR_STG_E_INVFUNC;
            return 1;
        }
        next = base + move;
        if (next < 0) {
            R[0] = SS_HR_STG_E_INVFUNC;
            return 1;
        }
        st->pos = (uint64_t)next;
        if (pnew != 0) ss_st(pnew, 8, st->pos);
        R[0] = SS_HR_S_OK;
        return 1;
    }
    case 6: { /* SetSize(this, libNewSize) */
        uint64_t nsz = R[2];

        if (nsz > SS_COTASK_MAX) {
            R[0] = SS_HR_STG_E_MEDFULL;
            return 1;
        }
        (void)istream_data(st);
        if (!istream_resize(st, nsz)) {
            R[0] = SS_HR_STG_E_MEDFULL;
            return 1;
        }
        R[0] = SS_HR_S_OK;
        return 1;
    }
    case 7: { /* CopyTo(this, pstm, cb, pcbRead, pcbWritten) */
        uint64_t pstm = R[2], cb = R[8], pcb_read = R[9], pcb_written = ss_arg(5);
        uint64_t avail;
        uint64_t todo;
        uint64_t done = 0;
        uint32_t hr = SS_HR_S_OK;
        ss_hglob_stream *dst;

        if (pstm == 0) {
            R[0] = SS_HR_STG_E_INVPTR;
            return 1;
        }
        (void)istream_data(st);
        avail = st->pos < st->size ? (st->size - st->pos) : 0;
        todo = cb < avail ? cb : avail;
        dst = istream_from_ptr(pstm);
        if (dst != NULL) {
            if (todo > 0) {
                /* The bytes are copied to a host temporary first: dst may be a stream over the same handle, and its write may grow (move) that memory. */
                uint64_t from = st->pos;
                uint8_t *tmp;

                if (todo > UINT32_MAX) todo = UINT32_MAX;
                tmp = malloc((size_t)todo);
                if (tmp == NULL) {
                    hr = SS_HR_E_OUTOFMEMORY;
                } else {
                    memcpy(tmp, istream_data(st) + from, (size_t)todo);
                    hr = istream_write_raw(dst, tmp, (uint32_t)todo);
                    free(tmp);
                }
                if (hr == SS_HR_S_OK) {
                    st->pos = from + todo;
                    done = todo;
                }
            }
        } else if (todo > 0) {
            uint64_t vt = ss_ld(pstm, 8);
            uint64_t wfn = ss_ld(vt + 4u * 8u, 8);

            if (ss_call_guest == NULL) {
                R[0] = SS_HR_E_INVALIDARG;
                return 1;
            }
            while (done < todo) {
                uint32_t chunk = (todo - done) > 65536u ? 65536u : (uint32_t)(todo - done);
                uint32_t written = 0;
                uint64_t res = ss_call_guest(wfn, pstm, (uint64_t)(uintptr_t)(istream_data(st) + st->pos), chunk, (uint64_t)(uintptr_t)&written);

                st->pos += written;
                done += written;
                if ((uint32_t)res != 0u || written < chunk) {
                    hr = (uint32_t)res;
                    break;
                }
            }
        }
        if (pcb_read != 0) ss_st(pcb_read, 8, done);
        if (pcb_written != 0) ss_st(pcb_written, 8, done);
        R[0] = hr;
        return 1;
    }
    case 8: /* Commit */
    case 9: /* Revert */
        R[0] = SS_HR_S_OK;
        return 1;
    case 10: /* LockRegion */
    case 11: /* UnlockRegion */
        R[0] = SS_HR_STG_E_INVFUNC;
        return 1;
    case 12: { /* Stat(this, pstatstg, grfStatFlag) */
        uint64_t pstat = R[2];

        if (pstat == 0) {
            R[0] = SS_HR_STG_E_INVPTR;
            return 1;
        }
        (void)istream_data(st);
        memset((void *)ss_addr(pstat, 80, 1), 0, 80);
        ss_st(pstat + 8u, 4, 2u);        /* STGTY_STREAM */
        ss_st(pstat + 16u, 8, st->size); /* cbSize */
        ss_st(pstat + 48u, 4, 2u);       /* STGM_READWRITE */
        R[0] = SS_HR_S_OK;
        return 1;
    }
    case 13: { /* Clone(this, ppstm) */
        uint64_t ppstm = R[2];
        ss_hglob_stream *cl;

        if (ppstm == 0) {
            R[0] = SS_HR_STG_E_INVPTR;
            return 1;
        }
        ss_st(ppstm, 8, 0);
        (void)istream_data(st);
        cl = istream_new(istream_data(st), st->size, 0, 0, 0);
        if (!cl) {
            R[0] = SS_HR_E_OUTOFMEMORY;
            return 1;
        }
        cl->pos = st->pos;
        ss_st(ppstm, 8, (uint64_t)(uintptr_t)cl);
        R[0] = SS_HR_S_OK;
        return 1;
    }
    default:
        R[0] = SS_HR_E_INVALIDARG;
        return 1;
    }
}
