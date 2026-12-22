/* Decision 0209 (crash1): shell32's file drag-and-drop family: DragAcceptFiles, DragQueryFileW and DragQueryFileA, DragQueryPoint, DragFinish.
 *
 * Learn (read 2026-11-04):
 *  - DragAcceptFiles (shellapi/nf-shellapi-dragacceptfiles) void f(HWND hWnd, BOOL fAccept): "Registers whether a window accepts dropped files"; fAccept TRUE "accepts dropped files", FALSE "to discontinue accepting
 *    dropped files"; "An application that calls DragAcceptFiles with the fAccept parameter set to TRUE has identified itself as able to process the WM_DROPFILES message". No return value, no error. The window
 *    records it in the extended style WS_EX_ACCEPTFILES 0x10 ("The window accepts drag-drop files", Extended Window Styles), which is how Windows' shell32 does it (reading of ReactOS and Wine, not of a Microsoft page).
 *  - DragQueryFileW (nf-shellapi-dragqueryfilew) UINT f(HDROP hDrop, UINT iFile, LPWSTR lpszFile, UINT cch): iFile 0xFFFFFFFF returns the number of files (iFile "returns unchanged"); an index below the number copies the
 *    name, NUL-terminated, to lpszFile and returns the characters copied without the NUL; lpszFile NULL returns the required size in characters without the NUL; "A nonzero value indicates a successful call".
 *  - DragQueryPoint (nf-shellapi-dragquerypoint) BOOL f(HDROP hDrop, POINT *ppt): fills ppt with "the coordinates of the mouse pointer at the time the file was dropped"; TRUE "if the drop occurred in the client area of
 *    the window; otherwise FALSE" (DROPFILES.fNC: "If this member is TRUE, pt specifies the screen coordinates of a point in a window's nonclient area. If it is FALSE, pt specifies the client coordinates").
 *  - DragFinish (nf-shellapi-dragfinish) void f(HDROP hDrop): "Releases memory that the system allocated for use in transferring file names to the application".
 *  - DROPFILES (shlobj_core/ns-shlobj_core-dropfiles) { DWORD pFiles; POINT pt; BOOL fNC; BOOL fWide; } followed, pFiles bytes from its start, by "a double null-terminated list of file names"; fWide zero = ANSI.
 *
 * The host side makes the HDROP and posts WM_DROPFILES with ss_drop_files_post (below): the DROPFILES block is a GMEM_FIXED block of GlobalAlloc (ss_glob.c) and DragFinish frees it. ss_drop_register() takes
 * the guest address of a DROPFILES block (the HDROP) and its owner's release function. The page does not say what the functions do with a handle they were not given; this implementation answers 0 / FALSE and changes nothing (a reading of Wine and ReactOS,
 * which lock the handle and fail), and DragFinish of such a handle does nothing. UNOFFICIAL where it says so.
 */
#ifndef SS_CRASH1_DRAG_H
#define SS_CRASH1_DRAG_H

#include <stdint.h>

#define SS_WS_EX_ACCEPTFILES 0x00000010u
#define SS_WM_DROPFILES      0x0233u

/* Makes `hdrop` (the guest address of a DROPFILES block) a handle that the four functions accept. release(hdrop) is called by DragFinish (may be NULL). Returns 1, or 0 when 32 are registered already. */
int ss_drop_register(uint64_t hdrop, void (*release)(uint64_t hdrop));
/* 1 when `hdrop` is registered and not finished. */
int ss_drop_is_live(uint64_t hdrop);

/* Host side, not a guest import: a file drop at (x, y) of the host. `list` is the UTF-16 file names, each ended by NUL, and an empty name ends it; `units` counts its units with that end.
 * (x, y) is a screen point, as WindowFromPoint takes it. A DROPFILES block (pFiles 20, pt the point in the client coordinates of the window of WindowFromPoint, fNC 0, fWide 1,
 * then the list) is made and registered. When the window under (x, y) or one of its parents has a registered IDropTarget (RegisterDragDrop), that target gets DragEnter, DragOver and Drop
 * with an IDataObject of CF_HDROP owning the block (ss_ole.c ss_ole_hdrop_object_new) and no WM_DROPFILES is posted. Otherwise the window must have WS_EX_ACCEPTFILES, and
 * WM_DROPFILES (Msg 0x0233, wParam the HDROP, lParam 0) is posted to the owner's queue of the window. 1 when the drop is delivered to a target or posted. Otherwise 0: no window
 * that takes the drop, a list without the empty name at its end (or with one before it), or a post that is refused; the block and the registration are then given back. */
int ss_drop_files_post(int32_t x, int32_t y, const uint16_t *list, uint32_t units);

/* shell32!DragAcceptFiles: void f(HWND rcx, BOOL edx). */
void ss_imp_DragAcceptFiles(void);
/* shell32!DragQueryFileW: UINT f(HDROP rcx, UINT edx, LPWSTR r8, UINT r9d). */
void ss_imp_DragQueryFileW(void);
/* shell32!DragQueryFileA: UINT f(HDROP rcx, UINT edx, LPSTR r8, UINT r9d). The same list and the same answers; the names are written as bytes, and a name with a
 * unit above ASCII stops (no code page conversion here). */
void ss_imp_DragQueryFileA(void);
/* shell32!DragQueryPoint: BOOL f(HDROP rcx, POINT *rdx). */
void ss_imp_DragQueryPoint(void);
/* shell32!DragFinish: void f(HDROP rcx). */
void ss_imp_DragFinish(void);

#endif
