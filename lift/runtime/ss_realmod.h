/* Real modules: a second PE that the build linked into the same program (rebased, lifted; decision 0080), next to the virtual
 * module table of ss_modules.c (decision 0015). Semantics: docs/decisions/0082-two-module-load-semantics.md; the mechanism was
 * measured on a synthetic PE in docs/investigations/stage1-two-module.md.
 *
 * A real module is a name and a base address that the link supplies in ss_realmod_table (below). Nothing is registered at run time
 * and the generator is not involved. Without a table (the default: ss_realmod.c holds weak definitions with count 0) no real
 * module exists, and the loader, GetModuleHandleW and GetProcAddress behave exactly as they did before this file.
 *
 * The handle of a real module is its base (decision 0080 D5; DllMain's hinstDLL is the same value). The image must be mapped at that
 * base before the first LoadLibrary of the module; its PE headers are read from memory then. Issue #1341: the link may map it at that
 * first LoadLibrary instead (ss_realmod_map_image, a weak hook of ss_realmod.c, defined by harness/two/main_two.c).
 *
 * ss_load.c and ss_modules.c reach these functions through weak references (SS_REALMOD_PRESENT): a program that links neither
 * ss_realmod.c nor a table (the unit tests of the single-module runtime) is unchanged. */
#ifndef SS_REALMOD_H
#define SS_REALMOD_H

#include <stdint.h>
#include <stddef.h>

/* One real module. `name` is lower-case with the extension, the spelling that normalize() of ss_load.c produces
 * ("dsp_ippv2_x64.dll"). `base` is the ImageBase of the mapped image (a multiple of 64 K, not SS_EXE_HANDLE, not a virtual module
 * handle). The name must not be a virtual module name (except a deferred module's, decision 0096: blend2d.dll and
 * quickfontcache_x64.dll are in ss_modules[] until they are lifted, and a real module of the same name wins over them everywhere);
 * at most 512 modules (RM_MAX of ss_realmod.c, Issue #1573), names and bases pairwise different. A table that breaks this stops the run on first use. */
typedef struct {
    const char *name;
    uint64_t base;
} ss_realmod_entry;

/* The link supplies these (a generated or hand-written unit). */
extern const ss_realmod_entry ss_realmod_table[];
extern const uint64_t ss_realmod_count;

#ifdef SS_REALMOD_IMPL
#define SS_REALMOD_REF
#else
#define SS_REALMOD_REF __attribute__((weak))
#define SS_REALMOD_PRESENT() (ss_realmod_find != 0)
#endif

/* Index of the real module with this normalized name, or -1. */
int ss_realmod_find(const char *name) SS_REALMOD_REF;
/* Index of the real module whose handle (= base) is h, or -1. */
int ss_realmod_find_handle(uint64_t h) SS_REALMOD_REF;

/* The number of table entries, and the name and base of entry idx (decision 0103). For files that must not name the table symbols
 * themselves: a program that links neither ss_realmod.c nor a table (the unit tests of the single-module runtime) still links
 * ss_vfs.c and ss_res.c, which reach the table only through weak references (guarded by SS_REALMOD_PRESENT). Since decision 0104
 * ss_vfs.c and ss_res.c use ss_realmod_find_handle, ss_realmod_base_of and ss_realmod_file_name for this, so nothing in the tree calls
 * these three; ss_realmod_base(idx) is ss_realmod_base_of(idx) without the range check. */
uint64_t ss_realmod_total(void) SS_REALMOD_REF;
const char *ss_realmod_name(int idx) SS_REALMOD_REF;
uint64_t ss_realmod_base(int idx) SS_REALMOD_REF;

/* kernel32!LoadLibraryW / LoadLibraryExW of a real module. Not loaded: DllMain(hinst = base, DLL_PROCESS_ATTACH, NULL) runs before
 * this returns; a zero result runs DllMain(hinst = base, DLL_PROCESS_DETACH, NULL), leaves the module not loaded and returns 0 (the
 * last error stays what DllMain set). Otherwise returns the base and the reference count is one. Already loaded (or being loaded by
 * its own DllMain): one more reference, DllMain is not entered again.
 * Issue #3008: path is the guest path (UTF-16, n units) that LoadLibrary named the module by (ss_load.c, load_with_path), NULL and 0 for a bare
 * name. The load that runs DllMain records it (ss_realmod_load_path) before DllMain runs, with '/' written as '\'; a DllMain that fails drops it.
 * A load of a module that is already loaded does not change the record. */
uint64_t ss_realmod_load(const char *api, int idx, const uint16_t *path, size_t n) SS_REALMOD_REF;

/* kernel32!FreeLibrary of a real module. A module that is not loaded stops, and so does a count that would reach zero (decision
 * 0082 D11: fail-closed, as for a virtual module). Otherwise one reference less and 1. */
uint64_t ss_realmod_free(const char *api, int idx) SS_REALMOD_REF;

/* kernel32!GetModuleHandleW of a real module: its base when loaded, 0 otherwise (the caller reports 126). While the module's own
 * DllMain runs it counts as not loaded (stage 1 prototype; not decided). */
uint64_t ss_realmod_module_handle(const char *api, int idx) SS_REALMOD_REF;

/* kernel32!GetProcAddress by name over the export directory of the mapped image: base + export RVA, or 0 when the name is not
 * exported. A forwarder, a module that is not loaded and a malformed export table stop. */
uint64_t ss_realmod_getproc(const char *api, int idx, const char *name) SS_REALMOD_REF;
/* Issue #1418: 0 while the module is not loaded (no DllMain has run and it is not mapped), else 1 (LOADING counts as loaded, as for ss_realmod_getproc). */
int ss_realmod_loaded(int idx) SS_REALMOD_REF;

/* Decision 0122 (PM item 6): DLL_THREAD_ATTACH (2) / DLL_THREAD_DETACH (3) for the real modules that are loaded now: DllMain(hinst = base, reason, NULL) in the context of the running thread. Attach goes in load order,
 * detach in the reverse order (a choice: Learn gives no order). With the environment variable SS_THREAD_NO_DLL_NOTIFY=1 nothing is delivered (the "not delivered" fallback of the decision, which is NOT what Windows does). */
void ss_realmod_thread_notify(uint32_t reason) SS_REALMOD_REF;

/* Issue #2515 (PIN-04): a call into the code of a real module (its DllMain) under the plugin guard. Returns rax. *faulted is 1 when a stop inside the call ended it
 * (the call returns 0 and the run goes on: ss_plugin_guard_fault), else 0. A stop outside every guard is not changed. */
uint64_t ss_plugin_call(const char *what, uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9, int *faulted) SS_REALMOD_REF;

/* Issue #2515 (PIN-04): 1 when va is in the executable code of a real module that is a DLL (not a program) and whose headers were read (loaded or not), else 0. */
int ss_realmod_code_contains(uint64_t va) SS_REALMOD_REF;

/* Issue #2515 (PIN-04): 1 when va is a known function entry of the host as a call under a plugin guard sees it (not a real module's code, not a separate plugin module), else 0. */
int ss_plugin_host_code(uint64_t va) SS_REALMOD_REF;

/* Issue #3176: prints the running counts of the real module of Vital.vst3 as one line "fle: warn: vital.vst3 totals: ..." when they changed since the last print (count-only).
 * Issue #3320: at_stop is 1 before a stop line (not capped) and 0 for the idle report (its classification totals are capped, ss_realmod.c). */
void ss_realmod_vital_totals(int at_stop) SS_REALMOD_REF;

/* Issue #3294: a math call (ss_env.c, ss_crt_vital.c) with a non-finite input (in1 or in2) or result (out): fn is its name, ra the return address of the call.
 * Counted for the calls of Vital.vst3 (ss_realmod.c), count-only; a math call checks its values first and calls this only when one is not finite. */
void ss_realmod_vital_nonfinite(const char *fn, uint64_t ra, double in1, double in2, double out) SS_REALMOD_REF;

/* Issue #3320: a classification call (_finite, _dclass, _fdclass in ss_env.c) with its name fn, the return address ra, its input bits, its result ret and
 * whether its input is non-finite. Counted for the calls of Vital.vst3 (ss_realmod.c), count-only. */
void ss_realmod_vital_classify(const char *fn, uint64_t ra, uint64_t bits, uint64_t ret, int nonfinite) SS_REALMOD_REF;

/* Base of the real module with index idx (0-based, in table order), or 0 when idx is not below the number of real modules. */
uint64_t ss_realmod_base_of(int idx) SS_REALMOD_REF;

/* 1 when the image of real module idx is in memory (every image when the link maps them all at start; else once ss_realmod_load has read its headers, at the first LoadLibrary, issue #1341), else 0. */
int ss_realmod_image_mapped(int idx) SS_REALMOD_REF;

/* Issue #1826: the index of the real module whose image is in memory (its headers are read) and holds address a, or -1. */
int ss_realmod_image_at(uint64_t a) SS_REALMOD_REF;

/* The module's own file name: the Name field of its export directory (IMAGE_EXPORT_DIRECTORY.Name, ASCII), copied to out (n bytes
 * including the NUL). Returns its length, or -1 when the image has no export directory or the name does not fit or is not ASCII.
 * A module that is not loaded stops. Decision 0104 (provisional): used for GetModuleFileNameW of a real module (ss_vfs.c). */
int ss_realmod_file_name(const char *api, int idx, char *out, unsigned n) SS_REALMOD_REF;

/* Decision 0183 (wrp1, PROVISIONAL): a module requested by a PATH
 * ("C:\...\Plugins\Fruity\Generators\Fruity Wrapper\Fruity Wrapper_x64.dll") is the real module `name` when the link's path table has an entry whose `suffix`
 * (lower-case, backslashes, no drive) is the tail of the requested path (ASCII case and '/' folded to '\'; the character before the tail is a separator or there is none).
 * Learn (LoadLibraryW): "If the string specifies a full path, the function searches only that path for the module"; the caller (ss_load.c) therefore also requires that the
 * path names a file of the virtual volume. Two files of the same name in different directories (the Generators and the Effects Fruity Wrapper) are two real modules with two table names. */
typedef struct {
    const char *suffix;
    const char *name;
} ss_realmod_path_entry;
extern const ss_realmod_path_entry ss_realmod_path_table[];
extern const uint64_t ss_realmod_path_count;
/* Index of the real module for the path u[0..n), or -1 (no entry matches, or the path has a non-ASCII unit). */
int ss_realmod_find_path(const uint16_t *u, size_t n) SS_REALMOD_REF;

/* Issue #1499 (Phase B): a program of the table is an .exe image (its PE Characteristics have no IMAGE_FILE_DLL) whose path-table suffix ends in ".exe". ShellExecuteW and ShellExecuteExW
 * start it when the file is the program's path on the virtual volume (ss_vfs_peek_file finds it) and the verb is NULL or "open" (the only verb a program has here). The start is a new
 * cooperative thread that runs the image's entry point with no argument (ss_realmod_shell_program). Its handle is returned in *thread: that thread is the program's process here
 * (hProcess of SHELLEXECUTEINFOW, when SEE_MASK_NOCLOSEPROCESS is set). Returns 1 when the program was started, 0 when the call is not for one (the caller answers as before).
 * The parameters and the directory of ShellExecute are not passed on: the command line stays the engine's. */
int ss_realmod_shell_program(const char *api, uint64_t verb, uint64_t file, uint64_t params, uint64_t *thread) SS_REALMOD_REF;
/* Issue #1499 (Phase B): ExitProcess on a program's thread ends only that thread, with `code`; the engine goes on. Returns only when the running thread is not a program's thread. */
void ss_realmod_program_end(uint32_t code) SS_REALMOD_REF;
/* Issue #1499 (Phase B): the image base of the program that the running thread is, or 0 (GetModuleHandle(NULL) of such a thread is this base). */
uint64_t ss_realmod_running_base(void) SS_REALMOD_REF;
/* Issue #1499 (Phase B): the command line of the program that the running thread is (the quoted path and the parameters of ShellExecute; UTF-16 and ASCII), or NULL. */
const uint16_t *ss_realmod_running_cmdline_w(void) SS_REALMOD_REF;
const char *ss_realmod_running_cmdline_a(void) SS_REALMOD_REF;
/* Issue #1501 (Phase B): the base of the program whose path u[0..n) names, when its image is in memory (it was started), else 0 (its version resource is the one of that image). */
uint64_t ss_realmod_program_image_base(const uint16_t *u, size_t n) SS_REALMOD_REF;
/* Issue #3008: the guest path that real module idx was loaded by (ss_realmod_load with a path) or started from (ss_realmod_shell_program), ASCII with '\',
 * copied to out (n bytes with the NUL); its length, or -1 when no path is recorded (a module loaded by its bare name, or not loaded) or the path does not fit. */
int ss_realmod_load_path(int idx, char *out, unsigned n) SS_REALMOD_REF;
/* Issue #1499 (Phase B): the full path that the program of real module idx was started from, copied to out (n bytes with the NUL); its length, or -1 when the module is not a program or the path does not fit. */
int ss_realmod_program_file(int idx, char *out, unsigned n) SS_REALMOD_REF;
/* Issue #1499 (Phase B): the protection of the program's image page at addr..addr+size (0x20 or 0x04), or 0 when the range is not in a program's image. */
uint32_t ss_realmod_program_protect(uint64_t addr, uint64_t size) SS_REALMOD_REF;

#endif
