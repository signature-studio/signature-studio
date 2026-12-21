/* Walls that the Fruity Wrapper reached inside the engine (decision 0183, PROVISIONAL). See ss_wall_wrp1.h. */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_vfs.h"
#include "ss_gdi.h"
#include "ss_spi.h"
#include "ss_wall_wrp1.h"

#define ERROR_INVALID_HANDLE 6u
#define ERROR_ALREADY_EXISTS 183u   /* winerror.h; the CreateJobObjectW page names the symbol, not the number */
#define MAX_PATH_UNITS 260u         /* the CreateJobObjectW page: "The name is limited to MAX_PATH characters" */
#define ERROR_FILE_NOT_FOUND 2u     /* winerror.h */
#define ERROR_NOT_SUPPORTED 50u
#define ERROR_INVALID_PARAMETER 87u
#define ERROR_INVALID_LEVEL 124u
#define ERROR_INVALID_PRINTER_NAME 1801u
#define SP_ERROR 0xFFFFFFFFu        /* wingdi.h: SP_ERROR (-1) as the int result of StartDoc, EndDoc, StartPage, EndPage and SetAbortProc */

typedef struct {
    int live;           /* the job object exists */
    uint32_t handles;   /* open handles */
    uint16_t *name;     /* NULL for an unnamed job */
    size_t nlen;
    uint32_t limit_flags;
    int have_limits;
} job_ent;

static job_ent *jobs;
static uint64_t jobs_n, jobs_cap, jobs_live;
/* one entry per ISSUED HANDLE: handle i (0-based) refers to job obj[i] */
static uint64_t *hobj;
static uint8_t *hlive;
static uint64_t h_n, h_cap;
static int hook_registered;

unsigned ss_job_live(void) { return (unsigned)jobs_live; }

static int in_region(uint64_t h) { return h > SS_JOB_HANDLE_BASE && h < SS_JOB_HANDLE_BASE + SS_JOB_REGION_SIZE; }

static int64_t h_index(uint64_t h)
{
    uint64_t off, i;
    if (!in_region(h)) return -1;
    off = h - SS_JOB_HANDLE_BASE;
    if (off % 4u) return -1;
    i = off / 4u - 1u;
    return i < h_n ? (int64_t)i : -1;
}

/* CloseHandle of a job handle (through ss_vfs_add_close_hook). Learn (CreateJobObjectW): "The job is destroyed when its last handle has been closed and all associated processes have exited";
 * no process can be assigned here, so the job is destroyed with its last handle. A closed handle fails with 0 and ERROR_INVALID_HANDLE (the page names no code: inference, as ss_event.c). */
static int job_close_hook(uint64_t h)
{
    int64_t i;
    if (!in_region(h)) return 0;
    i = h_index(h);
    if (i < 0) ss_stop("CloseHandle", "job handle value was not issued by this runtime");
    if (!hlive[i]) {
        ss_set_last_error(ERROR_INVALID_HANDLE);
        R[0] = 0;
        return 1;
    }
    hlive[i] = 0;
    if (--jobs[hobj[i]].handles == 0) {
        job_ent *j = &jobs[hobj[i]];
        j->live = 0;
        free(j->name);
        j->name = NULL;
        jobs_live--;
    }
    R[0] = 1;
    return 1;
}

static uint64_t new_handle(const char *api, uint64_t obj)
{
    if (h_n == h_cap) {
        uint64_t nc = h_cap ? h_cap * 2 : 16;
        uint64_t *no = realloc(hobj, nc * sizeof *no);
        uint8_t *nl;
        if (!no) ss_stop(api, "out of memory");
        hobj = no;
        nl = realloc(hlive, nc);
        if (!nl) ss_stop(api, "out of memory");
        hlive = nl;
        h_cap = nc;
    }
    if (h_n + 2 >= SS_JOB_REGION_SIZE / 4u) ss_stop(api, "job handle region exhausted");
    hobj[h_n] = obj;
    hlive[h_n] = 1;
    jobs[obj].handles++;
    h_n++;
    return SS_JOB_HANDLE_BASE + 4u * h_n;
}

/* kernel32!CreateJobObjectW. Learn: "Creates or opens a job object"; lpJobAttributes NULL = default security descriptor and a non-inheritable handle; lpName: limited to MAX_PATH characters, NULL = no name,
 * "Name comparison is case-sensitive"; success returns a handle with JOB_OBJECT_ALL_ACCESS; "If the object existed before the function call, the function returns a handle to the existing job object and
 * GetLastError returns ERROR_ALREADY_EXISTS"; a new job has zero accounting, no active limits and no processes. Implemented: NULL security attributes (a structure stops by name: security descriptors and
 * inheritance are not modelled), unnamed and named jobs among the jobs of this runtime. NOT modelled (the page says it, the runtime has no such objects): a name equal to an event / semaphore / mutex /
 * waitable timer / file mapping gives ERROR_INVALID_HANDLE on Windows (the page); this runtime has no cross-kind namespace (named events are not implemented, ss_event.c), so such a clash is not detected
 * (S-wrp1-job-namespace). The last error is left alone on a plain success (the page does not say it is cleared). */
void ss_imp_CreateJobObjectW(void)
{
    static const char api[] = "CreateJobObjectW";
    uint64_t attrs = R[1], name = R[2], obj = 0;
    uint16_t *nm = NULL;
    size_t nlen = 0;
    int existing = 0;

    if (attrs != 0) ss_stop(api, "lpJobAttributes is not NULL (security descriptors and inheritance are not modelled)");
    if (name != 0) {
        nm = ss_w_read_alloc(api, name, MAX_PATH_UNITS + 1u, &nlen);
        if (nlen > MAX_PATH_UNITS) ss_stop(api, "a name longer than MAX_PATH characters: the page names no result");
        for (obj = 0; obj < jobs_n; obj++)
            if (jobs[obj].live && jobs[obj].name && jobs[obj].nlen == nlen && memcmp(jobs[obj].name, nm, nlen * 2u) == 0) { existing = 1; break; }
    }
    if (!hook_registered) {
        ss_vfs_add_close_hook(job_close_hook);
        hook_registered = 1;
    }
    if (!existing) {
        if (jobs_n == jobs_cap) {
            uint64_t nc = jobs_cap ? jobs_cap * 2 : 8;
            job_ent *n = realloc(jobs, nc * sizeof *n);
            if (!n) ss_stop(api, "out of memory");
            jobs = n;
            jobs_cap = nc;
        }
        obj = jobs_n++;
        memset(&jobs[obj], 0, sizeof jobs[obj]);
        jobs[obj].live = 1;
        jobs[obj].name = nm;
        jobs[obj].nlen = nlen;
        jobs_live++;
        nm = NULL;
    }
    free(nm);
    R[0] = new_handle(api, obj);
    if (existing) ss_set_last_error(ERROR_ALREADY_EXISTS);
}

/* kernel32!SetInformationJobObject. Learn: "Sets limits for a job object"; hJob must have JOB_OBJECT_SET_ATTRIBUTES (handles from CreateJobObjectW have JOB_OBJECT_ALL_ACCESS); JobObjectExtendedLimitInformation
 * = 9 takes a JOBOBJECT_EXTENDED_LIMIT_INFORMATION whose first member is JOBOBJECT_BASIC_LIMIT_INFORMATION {LARGE_INTEGER PerProcessUserTimeLimit, LARGE_INTEGER PerJobUserTimeLimit, DWORD LimitFlags, ...}
 * (member order of the structure pages; LimitFlags is at offset 16 by natural alignment); success is nonzero; failure is 0 with the last error set. The page names no error for a wrong
 * cbJobObjectInformationLength: the wrapper passes 0x6c (108) for class 9 while sizeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION) on x64 is larger (the SDK header, not the page) and does not look at the result.
 * S-wrp1-job-length: the length is NOT validated (only that the 20 bytes up to and including LimitFlags are inside it); the limits are recorded and nothing is enforced (no process can be assigned). An invalid or
 * closed handle: 0 and ERROR_INVALID_HANDLE (inference). Other information classes stop by name. */
void ss_imp_SetInformationJobObject(void)
{
    static const char api[] = "SetInformationJobObject";
    uint64_t h = R[1], info = R[8];
    uint32_t cls = (uint32_t)R[2], cb = (uint32_t)R[9];
    int64_t i;

    if (h == 0) {
        ss_set_last_error(ERROR_INVALID_HANDLE);
        R[0] = 0;
        return;
    }
    i = h_index(h);
    if (i < 0) ss_stop(api, "handle was not issued as a job object by this runtime");
    if (!hlive[i]) {
        ss_set_last_error(ERROR_INVALID_HANDLE);
        R[0] = 0;
        return;
    }
    if (cls != 9u) ss_stop(api, "only JobObjectExtendedLimitInformation (9) is modelled");
    if (info == 0 || cb < 20u) ss_stop(api, "the information buffer does not reach LimitFlags: the page names no result");
    jobs[hobj[i]].limit_flags = (uint32_t)ss_ld(info + 16u, 4);
    jobs[hobj[i]].have_limits = 1;
    R[0] = 1;
}

/* kernel32!AssignProcessToJobObject: BOOL f(HANDLE hJob rcx, HANDLE hProcess rdx). */
void ss_imp_AssignProcessToJobObject(void)
{
    uint64_t h = R[1], hproc = R[2];
    int64_t i = h_index(h);

    if (i < 0 || !hlive[i]) {
        ss_set_last_error(ERROR_INVALID_HANDLE);
        R[0] = 0;
        return;
    }
    if (hproc == UINT64_C(0xFFFFFFFFFFFFFFFF)) {
        R[0] = 1;
        return;
    }
    ss_set_last_error(ERROR_INVALID_HANDLE);
    R[0] = 0;
}

/* ---- Issue #2240: the rest of the Fruity Wrapper's direct calls (harness/seeds/wrp1-held-imports.txt, status direct) ---- */

/* kernel32!AddVectoredExceptionHandler: PVOID f(ULONG First rcx, PVECTORED_EXCEPTION_HANDLER Handler rdx). Learn: "Adds a vectored exception handler to the process"; First nonzero
 * puts the handler first in the list; the return value is the handle of the handler, NULL on failure. A NULL Handler fails with ERROR_INVALID_PARAMETER (inference: the page names no
 * code). This runtime does not raise a Win32 exception into the guest (a fault stops by name), so a handler is kept and never called. When SS_VEH_MAX handlers are kept, the call
 * fails with NULL and ERROR_NOT_ENOUGH_MEMORY (inference: the page names no code for a full list; ADR-010: a recoverable failure does not stop the run). The handle of slot i is
 * SS_VEH_HANDLE_BASE + 16 * (i + 1). RemoveVectoredExceptionHandler clears a slot, and a later call takes the first cleared slot again. */
#define SS_VEH_HANDLE_BASE UINT64_C(0x7FFAE0000000)
#define SS_VEH_MAX 64u
#define ERROR_NOT_ENOUGH_MEMORY 8u  /* winerror.h */
static uint64_t veh_handler[SS_VEH_MAX];   /* the Handler of each slot; 0 for a cleared slot */
static unsigned veh_n;                     /* the slots made so far */

void ss_imp_AddVectoredExceptionHandler(void)
{
    unsigned i = 0;

    if (R[2] == 0) {
        ss_set_last_error(ERROR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    while (i < veh_n && veh_handler[i] != 0) i++;
    if (i == SS_VEH_MAX) {
        ss_set_last_error(ERROR_NOT_ENOUGH_MEMORY);
        R[0] = 0;
        return;
    }
    veh_handler[i] = R[2];
    if (i == veh_n) veh_n++;
    R[0] = SS_VEH_HANDLE_BASE + 16u * (i + 1u);
}

/* kernel32!RemoveVectoredExceptionHandler: ULONG f(PVOID Handle). Learn: "Removes a vectored exception handler from the process"; the return value is nonzero on
 * success. A handle that AddVectoredExceptionHandler issued clears its slot and gives nonzero. A handle that is cleared already gives 0 with ERROR_INVALID_PARAMETER
 * (inference: the page names no code for it). A value that no call issued is not answered: it stops by name. */
void ss_imp_RemoveVectoredExceptionHandler(void)
{
    uint64_t h = R[1];
    uint64_t slot;

    if (h <= SS_VEH_HANDLE_BASE || (h - SS_VEH_HANDLE_BASE) % 16u != 0 || (h - SS_VEH_HANDLE_BASE) / 16u > veh_n)
        ss_stop("RemoveVectoredExceptionHandler", "a handle that AddVectoredExceptionHandler did not issue: not answered");
    slot = (h - SS_VEH_HANDLE_BASE) / 16u - 1u;
    if (veh_handler[slot] == 0) {
        ss_set_last_error(ERROR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    veh_handler[slot] = 0;
    R[0] = 1;
}

/* PE image helpers (Learn: PE Format). The NT headers are at base + e_lfanew (the DOS header's word at 0x3C); PE32+ (magic 0x20B, the only image the guest has) has the
 * optional header at NT + 24: NumberOfRvaAndSizes at +108, the data directories at +112 (8 bytes each: VirtualAddress, Size), SizeOfHeaders at +60. The section table follows
 * the optional header (SizeOfOptionalHeader at NT + 20, NumberOfSections at NT + 6); a section header is 40 bytes: VirtualSize +8, VirtualAddress +12, SizeOfRawData +16,
 * PointerToRawData +20. */
static uint64_t pe_nt_headers(uint64_t base)
{
    uint64_t nt;

    if (base == 0 || ss_ld(base, 2) != 0x5A4Du) return 0;
    nt = base + ss_ld(base + 0x3Cu, 4);
    if (ss_ld(nt, 4) != 0x00004550u || ss_ld(nt + 24u, 2) != 0x20Bu) return 0;
    return nt;
}

/* The section header of the section that holds `rva`, or 0. The span is VirtualSize, or SizeOfRawData when VirtualSize is 0 (a choice: the imagehlp pages give no span). */
static uint64_t section_of(uint64_t nt, uint32_t rva)
{
    uint64_t sec = nt + 24u + ss_ld(nt + 20u, 2);
    uint32_t n = (uint32_t)ss_ld(nt + 6u, 2), k;

    for (k = 0; k < n; k++, sec += 40u) {
        uint32_t va = (uint32_t)ss_ld(sec + 12u, 4);
        uint32_t vsz = (uint32_t)ss_ld(sec + 8u, 4);
        uint32_t span = vsz ? vsz : (uint32_t)ss_ld(sec + 16u, 4);

        if (rva >= va && rva - va < span) return sec;
    }
    return 0;
}

/* The address of `rva` in the file layout (ImageRvaToVa): the headers (below SizeOfHeaders) are at their RVA, a section's bytes at PointerToRawData + (rva - VirtualAddress). */
static uint64_t file_rva_to_va(uint64_t nt, uint64_t base, uint32_t rva)
{
    uint64_t sec = section_of(nt, rva);

    if (sec != 0) return base + ss_ld(sec + 20u, 4) + (rva - (uint32_t)ss_ld(sec + 12u, 4));
    if (rva < ss_ld(nt + 84u, 4)) return base + rva;
    return 0;
}

/* dbghelp imagehlp!ImageRvaToVa: PVOID f(PIMAGE_NT_HEADERS NtHeaders rcx, PVOID Base rdx, ULONG Rva r8, PIMAGE_SECTION_HEADER *LastRvaSection r9). Learn: the address of the RVA in the
 * image at Base, for an image mapped as a file; NULL when no section and no header holds the RVA. LastRvaSection receives the section that holds the RVA (its address in guest memory), or 0
 * when there is none (a choice: the page says only that it is "the last section"). */
void ss_imp_ImageRvaToVa(void)
{
    uint64_t nt = R[1], base = R[2], sec_out = R[9];
    uint32_t rva = (uint32_t)R[8];
    uint64_t sec = nt != 0 && base != 0 ? section_of(nt, rva) : 0;

    if (sec_out != 0) ss_st(sec_out, 8, sec);
    R[0] = nt != 0 && base != 0 ? file_rva_to_va(nt, base, rva) : 0;
}

/* dbghelp imagehlp!ImageDirectoryEntryToData: PVOID f(PVOID Base rcx, BOOLEAN MappedAsImage rdx, USHORT DirectoryEntry r8, PULONG Size r9). Learn: the directory's address in the image at
 * Base; MappedAsImage TRUE: the image is loaded (RVA = Base + RVA), FALSE: the file layout (ImageRvaToVa). NULL with *Size = 0 when the image has no such directory (an entry beyond
 * NumberOfRvaAndSizes, or an RVA of 0 or a size of 0). */
void ss_imp_ImageDirectoryEntryToData(void)
{
    uint64_t base = R[1], size_out = R[9], nt = pe_nt_headers(base);
    uint32_t entry = (uint16_t)R[8], rva, sz;
    uint64_t dd;

    R[0] = 0;
    if (size_out != 0) ss_st(size_out, 4, 0);
    if (nt == 0 || entry >= ss_ld(nt + 24u + 108u, 4)) return;
    dd = nt + 24u + 112u + 8u * (uint64_t)entry;
    rva = (uint32_t)ss_ld(dd, 4);
    sz = (uint32_t)ss_ld(dd + 4u, 4);
    if (rva == 0 || sz == 0) return;
    R[0] = (uint8_t)R[2] != 0 ? base + rva : file_rva_to_va(nt, base, rva);
    if (R[0] != 0 && size_out != 0) ss_st(size_out, 4, sz);
}

/* gdi32!EnumFontsW: int f(HDC hdc rcx, LPCWSTR lpszFace rdx, FONTENUMPROCW lpFontFunc r8, LPARAM lParam r9). Learn (EnumFontsW): "For each font with the specified typeface name, the
 * EnumFonts function retrieves information about that font and passes it to the application defined callback function"; lpLogfont "If lpFaceName is NULL, EnumFonts randomly selects
 * and enumerates one font of each available typeface"; "Enumeration continues until there are no more fonts or the callback function returns zero"; the return value is "the last
 * value returned by the callback function". The model is the one of EnumFontFamiliesExW (ss_gdi.c, decision 0098): the one font of this environment is the system font (face
 * SS_SPI_FONT_FACE, weight SS_SPI_FONT_WEIGHT). A NULL or empty face name, or that face by name (ASCII case folding), calls lpFontFunc once, as int f(const LOGFONTW *rcx,
 * const TEXTMETRICW *rdx, DWORD FontType r8, LPARAM r9), and returns the value the callback returned. LOGFONTW lfWeight and lfFaceName and TEXTMETRICW tmWeight (after the seven
 * LONG members, 28 bytes) hold the font; the other members are written as 0 (undecided). Another face name matches no font: the callback is not called and the result is 1 (the
 * value EnumFontFamiliesExW gives for the same case). A NULL callback: 0 and ERROR_INVALID_PARAMETER (inference, as ss_gdi.c). The hdc is not checked: no DC state is modelled for
 * this enumeration. Both structures are written on the guest stack below the caller's stack pointer for the duration of the call, as in ss_gdi.c. */
#define SS_WRP1_TEXTMETRICW_SIZE 60u    /* wingdi.h: the members are 57 bytes, padded to the 4-byte alignment */
#define SS_WRP1_TM_WEIGHT        28u
extern uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9) __attribute__((weak));

static uint16_t fold_ascii(uint16_t c)
{
    return c >= 'A' && c <= 'Z' ? (uint16_t)(c + 32u) : c;
}

/* 1 when lpszFace is NULL or the empty string or the system font's face (ASCII case folding), else 0. */
static int enum_fonts_matches(uint64_t lpsz)
{
    static const char face[] = SS_SPI_FONT_FACE;
    unsigned i, n = (unsigned)sizeof face - 1u;

    if (lpsz == 0 || (uint16_t)ss_ld(lpsz, 2) == 0) return 1;
    for (i = 0; i <= n; i++) {
        uint16_t c = (uint16_t)ss_ld(lpsz + 2u * i, 2);

        if (i < n ? fold_ascii(c) != fold_ascii((uint8_t)face[i]) : c != 0) return 0;
    }
    return 1;
}

void ss_imp_EnumFontsW(void)
{
    static const char api[] = "EnumFontsW";
    static const char face[] = SS_SPI_FONT_FACE;
    uint64_t lpsz = R[2], proc = R[8], param = R[9], sp = R[4];
    uint64_t lf, tm, cb;
    unsigned i;

    if (proc == 0) {
        ss_set_last_error(ERROR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (!enum_fonts_matches(lpsz)) {
        R[0] = 1;
        return;
    }
    if (ss_call_guest == NULL) ss_stop(api, "the guest callback mechanism is not linked");

    lf = (sp - 0x200) & ~UINT64_C(15);
    tm = lf + 0x100;
    for (i = 0; i < SS_GDI_LOGFONTW_SIZE; i += 4) ss_st(lf + i, 4, 0);
    for (i = 0; i < SS_WRP1_TEXTMETRICW_SIZE; i += 4) ss_st(tm + i, 4, 0);
    ss_st(lf + SS_GDI_LF_WEIGHT, 4, SS_SPI_FONT_WEIGHT);
    ss_st(tm + SS_WRP1_TM_WEIGHT, 4, SS_SPI_FONT_WEIGHT);
    for (i = 0; i < sizeof face - 1u; i++) ss_st(lf + SS_GDI_LF_FACENAME + 2u * i, 2, (uint8_t)face[i]);
    R[4] = lf;
    cb = ss_call_guest(proc, lf, tm, SS_GDI_TRUETYPE_FONTTYPE, param);
    R[4] = sp;
    R[0] = (uint32_t)cb;
}

/* user32!TranslateMDISysAccel: BOOL f(HWND hWndClient rcx, LPMSG lpMsg rdx). Learn: "translates ... accelerator keys ... for an MDI child window"; nonzero when the message is translated.
 * No MDI client window exists in this runtime (DefFrameProcW creates none), so no message is translated and the answer is 0. */
void ss_imp_TranslateMDISysAccel(void)
{
    R[0] = 0;
}

/* gdi32!StartDocW, EndDoc, StartPage, EndPage, SetAbortProc: the printing functions answer SP_ERROR (-1) with ERROR_NOT_SUPPORTED (inference: the pages name no code for
 * a device without a printer). No printing DC exists here: gdi32!CreateDCW and CreateICW answer NULL for every printer (above), so a print job never starts. StartDocW: (HDC rcx, const DOCINFOW *rdx).
 * EndDoc, StartPage, EndPage: (HDC rcx). SetAbortProc: (HDC rcx, ABORTPROC rdx). */
void ss_imp_StartDocW(void)
{
    ss_set_last_error(ERROR_NOT_SUPPORTED);
    R[0] = SP_ERROR;
}

void ss_imp_EndDoc(void)
{
    ss_set_last_error(ERROR_NOT_SUPPORTED);
    R[0] = SP_ERROR;
}

void ss_imp_StartPage(void)
{
    ss_set_last_error(ERROR_NOT_SUPPORTED);
    R[0] = SP_ERROR;
}

void ss_imp_EndPage(void)
{
    ss_set_last_error(ERROR_NOT_SUPPORTED);
    R[0] = SP_ERROR;
}

void ss_imp_SetAbortProc(void)
{
    ss_set_last_error(ERROR_NOT_SUPPORTED);
    R[0] = SP_ERROR;
}

/* shell32!SHAppBarMessage: UINT_PTR f(DWORD dwMessage rcx, PAPPBARDATA pData rdx). Learn: the application bar messages (ABM_NEW, ABM_GETSTATE, ...). No application bar is
 * modelled: every message answers 0 (the FALSE of ABM_NEW and ABM_SETPOS; for ABM_GETSTATE the state with no ABS_ flag). pData is not read. */
void ss_imp_SHAppBarMessage(void)
{
    R[0] = 0;
}

/* shell32!Shell_NotifyIconW: BOOL f(DWORD dwMessage rcx, PNOTIFYICONDATAW lpData rdx). Learn: the notification area (tray) icon; no tray is modelled, so the answer is FALSE with
 * ERROR_NOT_SUPPORTED (inference). lpData is not read. */
void ss_imp_Shell_NotifyIconW(void)
{
    ss_set_last_error(ERROR_NOT_SUPPORTED);
    R[0] = 0;
}

/* winspool.drv: no printer is modelled (EnumPrintersW lists none, GetDefaultPrinterW has no default, OpenPrinterW opens none). A printer handle is never issued, so
 * ClosePrinter and DocumentPropertiesW (the handle at rdx) fail with ERROR_INVALID_HANDLE (6), and OpenPrinterW fails with ERROR_INVALID_PRINTER_NAME (1801, the page
 * names the error of an unknown printer). OpenPrinterW (LPWSTR rcx, LPHANDLE rdx, LPPRINTER_DEFAULTSW r8): *phPrinter = 0 on failure. */
void ss_imp_OpenPrinterW(void)
{
    if (R[2] != 0) ss_st(R[2], 8, 0);
    ss_set_last_error(ERROR_INVALID_PRINTER_NAME);
    R[0] = 0;
}

void ss_imp_ClosePrinter(void)
{
    ss_set_last_error(ERROR_INVALID_HANDLE);
    R[0] = 0;
}

/* DocumentPropertiesW: LONG f(HWND rcx, HANDLE rdx, LPWSTR r8, PDEVMODEW r9, PDEVMODEW [rsp+0x28], DWORD [rsp+0x30]). A failure is a negative value (Learn). */
void ss_imp_DocumentPropertiesW(void)
{
    ss_set_last_error(ERROR_INVALID_HANDLE);
    R[0] = (uint32_t)-1;
}

/* winspool.drv!EnumPrintersW: BOOL f(DWORD Flags rcx, LPWSTR Name rdx, DWORD Level r8, LPBYTE pPrinterEnum r9, DWORD cbBuf [rsp+0x28], LPDWORD pcbNeeded [rsp+0x30],
 * LPDWORD pcReturned [rsp+0x38]). Learn: the levels 1, 2, 4 and 5; another level fails with ERROR_INVALID_LEVEL (124). With no printer the enumeration succeeds with
 * *pcbNeeded = 0 and *pcReturned = 0. */
void ss_imp_EnumPrintersW(void)
{
    uint32_t level = (uint32_t)R[8];
    uint64_t needed = ss_arg(6), returned = ss_arg(7);

    if (level != 1u && level != 2u && level != 4u && level != 5u) {
        ss_set_last_error(ERROR_INVALID_LEVEL);
        R[0] = 0;
        return;
    }
    if (needed != 0) ss_st(needed, 4, 0);
    if (returned != 0) ss_st(returned, 4, 0);
    R[0] = 1;
}

/* winspool.drv!GetDefaultPrinterW: BOOL f(LPWSTR pszBuffer rcx, LPDWORD pcchBuffer rdx). Learn: a NULL pcchBuffer is not valid (ERROR_INVALID_PARAMETER, inference); with no
 * default printer the function fails with ERROR_FILE_NOT_FOUND (inference: the page names no code), and *pcchBuffer = 0. */
void ss_imp_GetDefaultPrinterW(void)
{
    if (R[2] == 0) {
        ss_set_last_error(ERROR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    ss_st(R[2], 4, 0);
    ss_set_last_error(ERROR_FILE_NOT_FOUND);
    R[0] = 0;
}

/* ---- Issue #2435: the rest of the held pairs (harness/seeds/wrp1-held-imports.txt, status no-direct-call) ---- */

/* gdi32!CreateDCW and CreateICW (Learn CreateDC: "creates a device context for a specified device"; NULL on failure). Any device other than the display (pwszDriver "DISPLAY", ASCII case folded) is a
 * printer, and this runtime has none (EnumPrintersW lists none): NULL and ERROR_INVALID_PRINTER_NAME (1801, the code of OpenPrinterW here; the CreateDC page names no code: inference).
 * The display: a CreateDC DC is deleted with DeleteDC, and the DC of the display that this runtime has is the DC of GetDC(NULL), which DeleteDC stops on (ss_gdi.c). No such DC is modelled,
 * so the display stops by name. */
static int is_display_name(uint64_t p)
{
    static const char name[] = "display";
    unsigned i, n = (unsigned)sizeof name - 1u;

    if (p == 0) return 0;
    for (i = 0; i <= n; i++) {
        uint16_t c = (uint16_t)ss_ld(p + 2u * i, 2);

        if (i < n ? fold_ascii(c) != (uint8_t)name[i] : c != 0) return 0;
    }
    return 1;
}

static void create_dc_or_no_printer(const char *api, uint64_t driver)
{
    if (!is_display_name(driver)) {
        ss_set_last_error(ERROR_INVALID_PRINTER_NAME);
        R[0] = 0;
        return;
    }
    ss_stop(api, "the DISPLAY DC of CreateDC/CreateIC is not modelled: it must be deleted with DeleteDC, and the display DC of this runtime is the DC of GetDC(NULL), which DeleteDC stops on (ss_gdi.c)");
}

void ss_imp_CreateDCW(void)
{
    create_dc_or_no_printer("CreateDCW", R[1]);
}

void ss_imp_CreateICW(void)
{
    create_dc_or_no_printer("CreateICW", R[1]);
}

/* user32!DefMDIChildProcW: LRESULT f(HWND rcx, UINT rdx, WPARAM r8, LPARAM r9): the default window procedure of an MDI child window. No MDI client window exists in this runtime (see
 * TranslateMDISysAccel above), so no window of this runtime is an MDI child: the call gets the answer of DefWindowProcW for the same registers (ss_win.c; a message that it does not answer stops
 * by name there). */
extern void ss_imp_DefWindowProcW(void) __attribute__((weak));

void ss_imp_DefMDIChildProcW(void)
{
    if (!ss_imp_DefWindowProcW) ss_stop("DefMDIChildProcW", "DefWindowProcW is not linked (ss_win.c)");
    ss_imp_DefWindowProcW();
}
