/* ole32 answers: COM initialization state, task memory, CLSID strings, IsEqualGUID
 * (docs/decisions/0037-apis-oleaut-ole.md; the pages read are listed in docs/investigations/apis-oleaut-ole-run.md).
 * Same convention as ss_imports.h: arguments in R[1] (rcx), R[2] (rdx); the return value in R[0] (an HRESULT in eax,
 * zero-extended; IsEqualGUID a BOOL); the guest return address stays on the stack for the caller's ret. Single guest
 * thread only. A case the Microsoft pages do not define stops the run through ss_stop (ss_env.h). */
#ifndef SS_OLE_H
#define SS_OLE_H

#include <stdint.h>

#include "ss_com.h"

/* The largest block CoTaskMemAlloc hands out. Above it the call returns NULL, which the page allows ("insufficient
 * memory"); the limit is a limit of the virtual machine. */
#define SS_COTASK_MAX UINT64_C(0x40000000)

/* ole32!CoInitialize: HRESULT f(LPVOID pvReserved). OleInitialize: HRESULT f(LPVOID pvReserved).
 * ole32!CoInitializeEx: HRESULT f(LPVOID pvReserved, DWORD dwCoInit) (decision 0372: only dwCoInit 2 is answered).
 * CoUninitialize, OleUninitialize: void f(void). The apartment is always single-threaded (decision 0037). */
void ss_imp_CoInitialize(void);
void ss_imp_CoInitializeEx(void);
void ss_imp_CoUninitialize(void);
void ss_imp_OleInitialize(void);
void ss_imp_OleUninitialize(void);

/* ole32!CoTaskMemAlloc: LPVOID f(SIZE_T cb). CoTaskMemFree: void f(LPVOID). */
void ss_imp_CoTaskMemAlloc(void);
void ss_imp_CoTaskMemFree(void);

/* ole32!StringFromCLSID: HRESULT f(REFCLSID, LPOLESTR *). ProgIDFromCLSID: HRESULT f(REFCLSID, LPOLESTR *).
 * CLSIDFromString: HRESULT f(LPCOLESTR, LPCLSID). IsEqualGUID: BOOL f(REFGUID, REFGUID). */
void ss_imp_StringFromCLSID(void);
void ss_imp_ProgIDFromCLSID(void);
/* Decision 0129 (PROVISIONAL, S-com-registry-empty): ole32!CoCreateInstance: HRESULT f(REFCLSID rcx, LPUNKNOWN rdx, DWORD r8d, REFIID r9, LPVOID *ppv [5]); a CLSID that the virtual registry does not hold: *ppv = NULL, REGDB_E_CLASSNOTREG. See ss_ole.c. */
void ss_imp_CoCreateInstance(void);
void ss_imp_CLSIDFromString(void);
void ss_imp_IsEqualGUID(void);

/* shell32!SHGetMalloc (decision 0098, PROVISIONAL): HRESULT f(IMalloc **ppMalloc). rcx. Returns S_OK and an IMalloc pointer to one object of this
 * runtime whose allocator is the task allocator of CoTaskMemAlloc above (the Learn page of SHGetMalloc says CoTaskMemAlloc / CoTaskMemFree are
 * "the equivalent"). The object is { vtable pointer } followed by the nine IMalloc slots in the order of the interface (QueryInterface, AddRef,
 * Release, Alloc, Realloc, Free, GetSize, DidAlloc, HeapMinimize: the order of objidl.h, which the Learn pages do not print; the guest's call
 * offsets 0x10, 0x28 and 0x38 are Release, Free and DidAlloc in it). The slots hold the pseudo-VAs of five rows of the response table
 * (shell32.dll, "IMalloc::Release", "IMalloc::Free", "IMalloc::DidAlloc", "IMalloc::unimplemented"), found through ss_resp_table, so the
 * lifted code reaches them through ss_dispatch. Each SHGetMalloc counts one reference; Release answers the count after the decrement.
 * Free and DidAlloc are those of the pages: Free(NULL) has no effect, a live block is freed; DidAlloc(NULL) is -1, a live block 1, any other
 * pointer 0. The six other slots share one function that stops by name: the guest's call sites use Release, Free and DidAlloc only. */
void ss_imp_SHGetMalloc(void);
void ss_imp_IMalloc_Release(void);
void ss_imp_IMalloc_Free(void);
void ss_imp_IMalloc_DidAlloc(void);
void ss_imp_IMalloc_unimplemented(void) __attribute__((noreturn));

/* shell32!SHGetSpecialFolderLocation: HRESULT f(HWND hwnd, int csidl, PIDLIST_ABSOLUTE *ppidl) and shell32!SHGetPathFromIDListW: BOOL f(PCIDLIST_ABSOLUTE pidl,
 * LPWSTR pszPath) (decision 0116, PROVISIONAL; the notes are in ss_ole.c). CSIDL_FONTS and CSIDL_APPDATA only, the paths of SHGetFolderPathW; the ITEMIDLIST is a
 * CoTaskMemAlloc block of 12 bytes that the guest frees with CoTaskMemFree. */
void ss_imp_SHGetSpecialFolderLocation(void);
void ss_imp_SHGetPathFromIDListW(void);

/* Decision 0126 (walls 87 to 89, PROVISIONAL; the notes are in ss_ole.c): shell32!ILCreateFromPathW: PIDLIST_ABSOLUTE f(PCWSTR) (NULL for a path that the virtual file system does not hold), shell32!SHChangeNotifyRegister:
 * ULONG f(HWND, int, LONG, UINT, int, const SHChangeNotifyEntry *) (a registration that never delivers: S-shchange-no-events), shell32!SHChangeNotifyDeregister: BOOL f(ULONG). ILFree is ss_ole_il_free (called by the row of
 * ss_modules.c through a weak reference). ss_ole_shchange_live: the registrations not yet deregistered. */
void ss_imp_ILCreateFromPathW(void);
void ss_imp_SHChangeNotifyRegister(void);
void ss_imp_SHChangeNotifyDeregister(void);
void ss_ole_il_free(const char *api, uint64_t pidl);
uint64_t ss_ole_il_find_last(const char *api, uint64_t pidl);
uint64_t ss_ole_il_remove_last(const char *api, uint64_t pidl);
uint64_t ss_ole_il_clone(const char *api, uint64_t pidl);
uint64_t ss_ole_il_clone_first(const char *api, uint64_t pidl);
uint64_t ss_ole_il_is_equal(const char *api, uint64_t p1, uint64_t p2);
uint64_t ss_ole_il_combine(const char *api, uint64_t p1, uint64_t p2);
uint64_t ss_ole_il_get_size(const char *api, uint64_t pidl);
uint64_t ss_ole_il_get_next(const char *api, uint64_t pidl);
uint32_t ss_ole_shchange_live(void);

/* Decision 0126 (wall 90, PROVISIONAL; the notes are in ss_ole.c): ole32!RegisterDragDrop: HRESULT f(HWND, LPDROPTARGET) and ole32!RevokeDragDrop: HRESULT f(HWND): the registration of a window of the window table, with IUnknown::AddRef /
 * Release called in the guest. ss_ole_dragdrop_live: the registrations not yet revoked. ss_ole_dragdrop_target: the registered IDropTarget pointer for hwnd (0 if not registered). */
void ss_imp_RegisterDragDrop(void);
void ss_imp_RevokeDragDrop(void);
uint32_t ss_ole_dragdrop_live(void);
uint64_t ss_ole_dragdrop_target(uint64_t hwnd);

/* ole32!ReleaseStgMedium: void f(LPSTGMEDIUM rcx). Releases the storage medium (pUnkForRelease->Release, or GlobalFree/CoTaskMemFree/IUnknown::Release/DeleteObject by tymed) and clears it to TYMED_NULL. */
void ss_imp_ReleaseStgMedium(void);

/* COM method slot pseudo-VA range for OLE IStream (slots 0..13), IShellFolder (slots 14..26) and IDataObject of an OS file drop (slots 27..38) objects.
 * Collision-free slot range between SS_WIC_SLOT_BASE (0x7FF980000000) and SS_VFS_FILE_BASE (0x7FFA00000000). */
#define SS_OLE_SLOT_BASE UINT64_C(0x7FF990000000)
#define SS_OLE_SLOT_STEP UINT64_C(0x10)

/* ole32!CreateStreamOnHGlobal: HRESULT f(HGLOBAL hGlobal rcx, BOOL fDeleteOnRelease edx, LPSTREAM *ppstm r8). */
void ss_imp_CreateStreamOnHGlobal(void);

/* shell32!SHGetDesktopFolder: HRESULT f(IShellFolder **ppshf rcx). */
void ss_imp_SHGetDesktopFolder(void);

/* OLE drag-and-drop & clipboard helper imports (0x6f0000..0x730000 unit). */
void ss_imp_AttachThreadInput(void);
void ss_imp_CharToOemBuffW(void);
void ss_imp_OleGetClipboard(void);
void ss_imp_CoMarshalInterThreadInterfaceInStream(void);
void ss_imp_CoGetInterfaceAndReleaseStream(void);
void ss_imp_CreateILockBytesOnHGlobal(void);
void ss_imp_StgCreateDocfileOnILockBytes(void);

/* Method slot hook called by ss_win_try_thunk (ss_win.c): returns 1 if `va` is an OLE COM slot and ran it, else 0. */
int ss_ole_try_slot(uint64_t va);

/* Host side of an OS file drop (ss_crash1_drag.c): creates the IDataObject (CF_HDROP in TYMED_HGLOBAL) with the host's reference and takes ownership of `hdrop` on success.
 * ss_ole_hdrop_object_release gives that reference back. The last reference releases `hdrop` through `release_hdrop` and frees the object. */
uint64_t ss_ole_hdrop_object_new(uint64_t hdrop, void (*release_hdrop)(uint64_t));
void ss_ole_hdrop_object_release(uint64_t obj);

/* References of the SHGetMalloc object not yet released (for tests and tools). */
uint32_t ss_ole_shell_malloc_refs(void);

/* Calls of CoInitialize/OleInitialize not yet balanced (including those that returned S_FALSE), calls of
 * OleInitialize not yet balanced, and live CoTaskMemAlloc blocks (for tests and tools). */
uint32_t ss_ole_com_depth(void);
uint32_t ss_ole_ole_depth(void);
uint64_t ss_ole_task_live(void);

#endif
