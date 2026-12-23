/* The clipboard (decision 0171, wall ia1-W1: user32!IsClipboardFormatAvailable at the first mouse click on the main window; #1389 for the host clipboard).
 *
 * The clipboard of this environment starts EMPTY (no format) and holds what the guest puts there with SetClipboardData. The text of a CF_UNICODETEXT that the
 * guest sets goes to the page (ss_clip_host_write: the page writes it to the operating system's clipboard). The text of CF_UNICODETEXT that the guest asks
 * for is the operating system's (ss_clip_host_read: an ASYNC import, the page reads it, the engine waits for the answer): it is read once per open of the
 * clipboard, and the virtual formats answer when the page has no text. A bitmap (CF_DIB) that the guest sets goes to the page as a PNG the engine makes of it
 * (ss_clip_host_write_png: the page writes the PNG to the operating system's clipboard as image/png). The bitmap of the operating system's clipboard (CF_DIB, a paste) is its
 * image/png, read once per open (ss_clip_host_read_png, an ASYNC import, decoded by ss_png.c); ss_clip_host_probe_png answers the question about the format.
 * Same convention as ss_imports.h: arguments in R[1] (rcx), R[2] (rdx),
 * R[8] (r8), R[9] (r9); the Win32 return value in R[0]; the guest return address stays on the stack for the caller's ret.
 *
 * Rules are from Microsoft Learn (OpenClipboard, CloseClipboard, EmptyClipboard, IsClipboardFormatAvailable, CountClipboardFormats, EnumClipboardFormats,
 * GetClipboardData, SetClipboardData, Standard Clipboard Formats / Synthesized Clipboard Formats); what the pages leave open is a choice named S-ia1-clip-N in
 * docs/decisions/0171-user-operation-walls.md. */
#ifndef SS_CLIP_H
#define SS_CLIP_H

#include <stdint.h>

/* user32!OpenClipboard: BOOL f(HWND hWndNewOwner rcx). CloseClipboard: BOOL f(void). EmptyClipboard: BOOL f(void).
 * IsClipboardFormatAvailable: BOOL f(UINT format ecx). CountClipboardFormats: int f(void). EnumClipboardFormats: UINT f(UINT format ecx).
 * GetClipboardData: HANDLE f(UINT uFormat ecx). SetClipboardData: HANDLE f(UINT uFormat ecx, HANDLE hMem rdx). */
void ss_imp_OpenClipboard(void);
void ss_imp_CloseClipboard(void);
void ss_imp_EmptyClipboard(void);
void ss_imp_IsClipboardFormatAvailable(void);
void ss_imp_CountClipboardFormats(void);
void ss_imp_EnumClipboardFormats(void);
void ss_imp_GetClipboardData(void);
void ss_imp_SetClipboardData(void);

/* ole32!OleSetClipboard: HRESULT f(IDataObject *rcx). OleIsCurrentClipboard: HRESULT f(IDataObject *rcx). OleFlushClipboard: HRESULT f(void). */
void ss_imp_OleSetClipboard(void);
void ss_imp_OleIsCurrentClipboard(void);
void ss_imp_OleFlushClipboard(void);
uint64_t ss_clip_ole_object(void);

/* Inspection for tests and diagnostics: number of formats held, the format at index i (0 when out of range), whether the clipboard is open. */
unsigned ss_clip_count(void);
uint32_t ss_clip_format(unsigned i);
int ss_clip_is_open(void);

#endif
