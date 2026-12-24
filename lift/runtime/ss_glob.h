/* Global memory, atoms and string answers for IAT slots reached by a tail jump
 * (docs/decisions/0024-apis-a3-a5-a13.md, sources in docs/investigations/apis-a3-a5-a13-run.md). Same convention as
 * ss_imports.h: arguments in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9); the Win32 return value in R[0]; the guest
 * return address stays on the stack for the caller's ret. Single guest thread only. A case the Microsoft pages do
 * not define stops the run through ss_stop (ss_env.h). */
#ifndef SS_GLOB_H
#define SS_GLOB_H

#include <stdint.h>

/* Handles of GMEM_MOVEABLE objects (decision 0024). The page only says "a handle to the memory object", so the
 * value is a choice: SS_GLOBAL_HANDLE_BASE + SS_GLOBAL_HANDLE_STEP * (i + 1) for the i-th movable object, never
 * reused. The region is above the registry key handles (ss_vfs.h) and does not overlap the other handle regions. */
#define SS_GLOBAL_HANDLE_BASE UINT64_C(0x7FFA50000000)
#define SS_GLOBAL_HANDLE_STEP UINT64_C(16)
#define SS_GLOBAL_REGION_SIZE UINT64_C(0x10000000)

/* Atoms: the page gives 0xC000..0xFFFF for string atoms and 0x0001..0xBFFF for integer atoms. */
#define SS_ATOM_STRING_FIRST 0xC000u
#define SS_ATOM_STRING_LAST  0xFFFFu
/* The longest atom name accepted, in UTF-16 units. The pages say "no more than 255 bytes" and do not say whether the
 * terminating NUL counts, nor what happens above the limit: 126 units (252 bytes, 254 with the NUL) fit under both
 * readings; a longer name stops the run. */
#define SS_ATOM_MAX_UNITS 126u

/* kernel32!GlobalAlloc: HGLOBAL f(UINT uFlags, SIZE_T dwBytes). GlobalFree: HGLOBAL f(HGLOBAL).
 * GlobalLock: LPVOID f(HGLOBAL). GlobalUnlock: BOOL f(HGLOBAL). */
void ss_imp_GlobalAlloc(void);
void ss_imp_GlobalFree(void);
void ss_imp_GlobalLock(void);
void ss_imp_GlobalUnlock(void);
void ss_imp_GlobalSize(void);

/* kernel32!AddAtomW, FindAtomW, GlobalAddAtomW, GlobalFindAtomW: ATOM f(LPCWSTR). DeleteAtom, GlobalDeleteAtom: ATOM f(ATOM).
 * AddAtomW, FindAtomW and DeleteAtom use the local atom table; the Global ones use the global atom table. */
void ss_imp_AddAtomW(void);
void ss_imp_DeleteAtom(void);
void ss_imp_FindAtomW(void);
void ss_imp_GlobalAddAtomW(void);
void ss_imp_GlobalDeleteAtom(void);
void ss_imp_GlobalFindAtomW(void);

/* kernel32!MulDiv: int f(int, int, int). kernel32!lstrlenW: int f(LPCWSTR). */
void ss_imp_MulDiv(void);
void ss_imp_lstrlenW(void);

/* For the clipboard (ss_clip.c, #1389): a new GMEM_MOVEABLE object copied from `src` (0 when the host refuses the memory); the bytes of a live
 * movable object without a lock (0 for any other handle); the release of a movable object the runtime made. */
uint64_t ss_glob_movable_from(const void *src, uint64_t bytes);
int ss_glob_movable_bytes(uint64_t h, const uint8_t **p, uint64_t *n);
int ss_glob_movable_live(uint64_t h);
int ss_glob_movable_resize(uint64_t h, uint64_t bytes);
void ss_glob_movable_drop(uint64_t h);

/* Number of live GMEM_MOVEABLE objects and of live fixed blocks, and of live string atoms in the local and the
 * global table (for tests and tools). */
uint64_t ss_glob_movable_count(void);
uint64_t ss_glob_fixed_count(void);
/* The size of a live fixed block (GlobalAlloc without GMEM_MOVEABLE, or a LocalAlloc block) into *bytes and 1; 0 for any other value. */
int ss_glob_fixed_size(uint64_t h, uint64_t *bytes);
uint64_t ss_glob_atom_count(int global_table);

/* The fixed blocks of LocalAlloc and FormatMessageW (ALLOCATE_BUFFER): registered on the allocation, and released by LocalFree only when live (ss_glob_fixed_release). */
void ss_glob_fixed_add(void *p);
int ss_glob_fixed_release(uint64_t h);

#endif
