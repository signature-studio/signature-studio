/* In-memory virtual file system and the kernel32 file answers (docs/decisions/0018-virtual-fs-reg-env.md).
 * The host file system is never touched: the tree starts with one empty volume root "C:\" and only what the
 * guest creates exists. As in ss_imports.h, each stub sets the Win32 return value in R[0] and leaves the guest
 * return address on the stack for the caller's ret. The shared error numbers and helpers are in ss_env.h. */
#ifndef SS_VFS_H
#define SS_VFS_H

#include <stddef.h>
#include <stdint.h>

#include "ss_env.h"

/* Handle regions (decision 0018). They are above the process heap token (ss_sys.h 0x7FF700000000), the module
 * handles (0x7FF800000000 + 0x10000 * N, N <= 25), the response pseudo-VAs (0x7FF900000000 + 0x10 * k), and the CRT
 * FILE tokens (0x7FFC00000000 + 8 * k, ss_ucrt_stdio.h), and they do not overlap each other. Handle i (0-based) of a region is BASE + 4 * (i + 1): a multiple of 4 like a
 * Windows handle. A handle is only a token; nothing is mapped there. Values are never reused. */
#define SS_VFS_FILE_BASE UINT64_C(0x7FFA00000000)
#define SS_VFS_FIND_BASE UINT64_C(0x7FFA10000000)
#define SS_REG_KEY_BASE  UINT64_C(0x7FFA20000000)
#define SS_HANDLE_REGION_SIZE UINT64_C(0x10000000)

#define SS_INVALID_HANDLE_VALUE UINT64_C(0xFFFFFFFFFFFFFFFF)
#define SS_INVALID_FILE_ATTRIBUTES 0xFFFFFFFFu
#define SS_INVALID_FILE_SIZE 0xFFFFFFFFu
#define SS_INVALID_SET_FILE_POINTER 0xFFFFFFFFu

/* Layout sizes (MSDN: WIN32_FIND_DATAW, WIN32_FILE_ATTRIBUTE_DATA). Offsets follow from the member types. */
#define SS_FIND_DATA_SIZE 592u
#define SS_FIND_DATA_NAME_OFF 44u
#define SS_FILE_ATTR_DATA_SIZE 36u

/* The virtual clock: FILETIME of 2021-01-01T00:00:00Z, advanced by one second per change (no host clock). */
#define SS_VFS_CLOCK_START UINT64_C(132539328000000000)

void ss_imp_CreateFileW(void);
void ss_imp_ReadFile(void);
void ss_imp_WriteFile(void);
void ss_imp_CloseHandle(void);
void ss_imp_SetFilePointer(void);
/* Decision 0238 (load2, PROVISIONAL): answered for the files of the virtual volume (they stopped by name in ss_vol.c, decision 0078, and were answered only by the opt-in harness wraps of decision 0206). */
void ss_imp_SetFilePointerEx(void);
void ss_imp_FlushFileBuffers(void);
void ss_imp_FindFirstFileExW(void);
void ss_imp_GetFileSize(void);
void ss_vfs_get_file_information_by_handle_ex(void);
void ss_imp_SetFileTime(void);
void ss_imp_FindFirstFileW(void);
void ss_imp_FindNextFileW(void);
void ss_imp_FindClose(void);
void ss_imp_GetFileAttributesW(void);
/* Issue #3114: appends the last GetFileAttributesW results to the NUL-terminated string out (cap bytes), for the stop line of ExitProcess (ss_proc.c). */
void ss_vfs_attr_trace_text(char *out, size_t cap);
void ss_imp_GetFileAttributesExW(void);
void ss_imp_SetFileAttributesW(void);
void ss_imp_CreateDirectoryW(void);
void ss_imp_AreFileApisANSI(void);
void ss_imp_RemoveDirectoryW(void);
void ss_imp_DeleteFileW(void);
void ss_imp_CopyFileW(void);
void ss_imp_MoveFileW(void);
void ss_imp_GetFullPathNameW(void);
void ss_imp_PathCanonicalizeW(void);
void ss_imp_PathRelativePathToW(void);
void ss_imp_SHGetFileInfoW(void);
void ss_imp_GetCurrentDirectoryW(void);
void ss_imp_SetCurrentDirectoryW(void);
void ss_imp_GetTempPathW(void);
/* Decision 0132 (PROVISIONAL), wall 22: kernel32!GetTempFileNameW: UINT f(LPCWSTR, LPCWSTR, UINT, LPWSTR); only a nonzero uUnique (ss_vfs.c). */
void ss_imp_GetTempFileNameW(void);
void ss_imp_GetModuleFileNameW(void);
/* kernel32!GetModuleFileNameA: the ANSI form (decision 0102 W7). */
void ss_imp_GetModuleFileNameA(void);
void ss_imp_GetWindowsDirectoryW(void);
void ss_imp_GetSystemDirectoryW(void);

/* version!GetFileVersionInfoSizeW (decision 0098, PROVISIONAL; #1415 searches a name with no directory part as LoadLibrary does): DWORD f(LPCWSTR lptstrFilename rcx, LPDWORD lpdwHandle rdx). A path that is not in the
 * virtual file system returns 0 with the file-system error (2 or 3) and *lpdwHandle = 0; a path that is stops by name. */
void ss_imp_GetFileVersionInfoSizeW(void);

/* version!GetFileVersionInfoW (decision 0112, PROVISIONAL): BOOL f(LPCWSTR lptstrFilename rcx, DWORD dwHandle edx, DWORD dwLen r8d, LPVOID lpData r9). The failure of
 * GetFileVersionInfoSizeW for the same path (FALSE with the file-system error 2 or 3, lpData untouched); the same stops. version!VerQueryValueW: BOOL f(LPCVOID pBlock
 * rcx, LPCWSTR lpSubBlock rdx, LPVOID *lplpBuffer r8, PUINT puLen r9) stops in every case (no block of this environment exists). */
void ss_imp_GetFileVersionInfoW(void);
void ss_imp_VerQueryValueW(void);

/* Handles that other runtime files issue (decision 0024: duplicated process/thread handles in ss_vol.c, file mapping
 * objects in ss_vmap.c). CloseHandle asks each registered hook first; a hook returns 1 when the value is one of its
 * handles (it has then set R[0] and the last error as CloseHandle must) and 0 otherwise. Up to 4 hooks; registering
 * the same function twice is a no-op. */
void ss_vfs_add_close_hook(int (*hook)(uint64_t h));

/* For ss_vmap.c (CreateFileMappingW): the content and access of an open virtual file. Returns 1 and the data
 * pointer (valid until the next write to the file), the size and whether the handle was opened with read and with
 * write access; returns 0 for NULL, INVALID_HANDLE_VALUE, a closed handle or a find handle (the caller fails with
 * ERROR_INVALID_HANDLE). Returns 2 for a streamed file, and for a lazy file over the 256 MiB resident limit, with data NULL (read through ss_vfs_file_read_at),
 * 1 for a resident file (data NULL only if empty). An unissued handle stops the run. */
int ss_vfs_file_info(const char *api, uint64_t h, const uint8_t **data, uint64_t *size, unsigned *can_read, unsigned *can_write);

/* Decision 0178 (PROVISIONAL), for ss_wall_dlg1.c: the node (opaque, stable while the file exists), attributes, creation / last access / last write time (FILETIME ticks) and size of an open file, 0 for an
 * invalid handle; and SetEndOfFile's effect on the file pointer's position (1 done, 0 invalid handle, -1 not opened for writing, -2 host I/O failure,
 * -3 a range past the new end is locked by another handle: ERROR_LOCK_VIOLATION (33), which the caller sets; -4 the position or the file is over the 256 MiB resident limit: ERROR_DISK_FULL (112), which the caller sets). */
int ss_vfs_file_stat(const char *api, uint64_t h, const void **node, uint32_t *attrs, uint64_t *ct, uint64_t *at, uint64_t *wt, uint64_t *size);
int ss_vfs_file_set_end(const char *api, uint64_t h);
/* The file id of a node (ss_wall_dlg1.c GetFileInformationByHandle and FileIdInfo of GetFileInformationByHandleEx): the order in which the files were first asked about (1, 2, ...), stable while the file exists. */
uint32_t ss_vfs_file_id(const char *api, const void *node);

/* Decision 0183 (wrp1, PROVISIONAL), for ss_load.c: 1 when the UTF-16 path at the guest address names a FILE of the virtual volume (a directory, a missing file or a missing directory: 0). The same path rules as GetFileAttributesW. */
int ss_vfs_guest_is_file(const char *api, uint64_t guest);

/* C-3 (#1316): a guest file request (or a module load) that failed because the file, the directory or the module is not there (2, 3, 126) writes one line to the engine's stderr: missing-path: <api> <code> "<path>".
 * w is the path as the guest passed it (n UTF-16 units; n = 0 for the empty name). ss_vfs.c and ss_load.c call it; ss_load.c calls it through a weak reference (a link without the volume writes nothing). */
void ss_vfs_note_missing(const char *api, uint32_t err, const uint16_t *w, size_t n);
/* #1345: while on, ss_vfs_note_missing writes nothing. The harness turns it on while it puts the seed list: the directories it makes are looked up first (a miss is the reason to make one), and those are not requests of the guest. */
void ss_vfs_note_quiet(int on);

/* #2407: log the live Installed tree when the guest opens the Plugin database, even when the Browser reuses its cached tree. */
void ss_vfs_note_plugin_database(uint64_t guest_database_root);

/* wintrust!WinVerifyTrust and the crypt32 calls behind the engine's signer-name check (decision 0117, PROVISIONAL; the notes are in ss_vfs.c).
 * The runtime vouches for a file only through a table of CLAIMS that the harness fills before the guest runs (harness/authenticode_claims.h, from
 * harness/seeds/authenticode-claims.tsv; the tool that wrote that table, tools/authenticode_check.py, is not in this tree); a build whose harness registers nothing has an empty table and every
 * call stops by name, as before the decision. A claim is keyed by the guest's path of the file (compared without case). `established` is the
 * tool's result: the digest of the file and the signature value were found to match the embedded signer certificate. It is NOT a statement that the
 * certificate chain, revocation or time were verified (they were not). All strings and byte strings are copied. */
typedef struct {
    const char *guest_path;       /* ASCII, 1..259 characters */
    const char *row;              /* the file name of the table row, for messages */
    int established;              /* 1: digest and signature matched; 0: the row exists but does not hold */
    const char *why;              /* when not established: why (shown in the stop) */
    const char *signer_cn;        /* printable ASCII: what CertGetNameStringW(CERT_NAME_SIMPLE_DISPLAY_TYPE) answers */
    const uint8_t *issuer_der;    /* the signer certificate's issuer Name, DER */
    size_t issuer_len;
    const uint8_t *serial_be;     /* the signer certificate's serial number, unsigned big-endian */
    size_t serial_len;
} ss_trust_claim;

/* Handle region of the WinVerifyTrust state handles, certificate store handles, message handles (tokens: values are never reused). */
#define SS_TRUST_HANDLE_BASE UINT64_C(0x7FFA90000000)

/* Adds a claim. Returns 0, or -1 when a field is invalid, the path is already in the table, or the table (8 claims) is full. */
int ss_trust_claim_add(const ss_trust_claim *c);
/* Number of claims, number of live WinVerifyTrust states, crypt32 objects (stores + messages + contexts) not yet closed (for tests and tools). */
size_t ss_trust_claim_count(void);
unsigned ss_trust_states_live(void);
unsigned ss_trust_objects_live(void);

/* wintrust.dll!WinVerifyTrust: LONG f(HWND hwnd rcx, GUID *pgActionID rdx, LPVOID pWVTData r8).
 * crypt32.dll: CryptQueryObject (11 arguments), CryptMsgGetParam (CMSG_SIGNER_INFO_PARAM only), CertFindCertificateInStore (CERT_FIND_SUBJECT_CERT only),
 * CertGetNameStringW (CERT_NAME_SIMPLE_DISPLAY_TYPE only), CertFreeCertificateContext, CertCloseStore, CryptMsgClose. */
void ss_imp_WinVerifyTrust(void);
void ss_imp_CryptQueryObject(void);
void ss_imp_CryptMsgGetParam(void);
void ss_imp_CertFindCertificateInStore(void);
void ss_imp_CertGetNameStringW(void);
void ss_imp_CertFreeCertificateContext(void);
void ss_imp_CertCloseStore(void);
void ss_imp_CryptMsgClose(void);

/* Byte pointer for a resident file (1, valid until the next write; NULL for an empty file).
 * Returns 0 for a missing file, a streamed file and a lazy file over the 256 MiB limit; use ss_vfs_path_read for their bytes. */
int ss_vfs_peek_file(const uint16_t *wpath, const uint8_t **data, uint64_t *size);
/* Read an exact range without materializing the node. A NULL destination with length 0 queries the size. */
int ss_vfs_path_read(const uint16_t *wpath, uint64_t off, void *dst, size_t len, uint64_t *size);
int ss_vfs_file_read_at(const char *api, uint64_t h, uint64_t off, void *dst, size_t len);

/* Decision 0193 (fpick1, PROVISIONAL), for the browser file dialog bridge (ss_filedlg.c): the user's file is put on the volume from the host side, and a file the engine saved is looked at.
 * ss_vfs_make_dirs: 0 done, 1 invalid path, 5 a component is a file. ss_vfs_put_file: `data` is malloc'd and the volume TAKES IT OVER (also on failure); 0 done, 1 invalid path, 2 the target is a directory, 3 it is open,
 * 4 over the resident-file limit, 5 a directory component is a file. ss_vfs_file_state: 3 for a streamed file after a write error, 2 for other streamed files, 1 for resident/lazy files and 0 for no file.
 * The optional data output is NULL for streamed files (also empty and oversized lazy files). */
int ss_vfs_make_dirs(const uint16_t *wdir);
int ss_vfs_put_file(const uint16_t *wpath, uint8_t *data, uint64_t size);
int ss_vfs_file_state(const uint16_t *wpath, uint64_t *size, unsigned *opens, uint64_t *wt, const uint8_t **data);

/* Decision 0314 (PROVISIONAL): lazy files of the install tree. The volume keeps the size, attributes and times of a file and asks the HOST for its bytes when the guest reads them; the runtime itself touches no host file.
 *   ss_vfs_lazy_set_reader: the one read function (ctx is passed back). It must copy exactly `n` bytes of the logical byte string of `stream`, starting at `off`, into `dst` and return 1, or return 0 (the guest's request for those bytes fails with ERROR_READ_FAULT, or the write or copy that needed them fails; the run goes on).
 *   ss_vfs_lazy_add_stream: registers a stream of `logical` bytes; returns its number (0, 1, ...) or -1 when 512 streams exist (#1345).
 *   ss_vfs_put_lazy_file: the file "C:\dir\name" (missing directories are made) whose bytes are [off, off + size) of `stream`; attrs: ARCHIVE 0x20, READONLY 0x01, HIDDEN 0x02, SYSTEM 0x04 (others are ignored);
 *     filetime: creation = last access = last write (FILETIME ticks). Size 0 makes an ordinary empty file. 0 done; 1 invalid path; 2 the path is a directory; 5 a directory component is a file;
 *     6 the stream or the byte range does not exist; 7 the path already holds a file (it is NOT replaced: a file that was put with its bytes before the index was read wins).
 *   ss_vfs_put_dir: the directory (and the ones above it) with these attributes and times; an existing directory only gets the attributes and times. 0 done, 1 invalid path, 5 a component is a file.
 *   ss_vfs_lazy_files: the number of files that are still lazy (and their bytes in *bytes when not NULL).
 * A write, SetEndOfFile, CreateFileMapping or a host-side peek makes the file ordinary first (the whole file is read once); a lazy file over the 256 MiB limit cannot be made ordinary: a write and a
 * SetEndOfFile answer the limit, and its mapping and its readers read its bytes through ss_vfs_file_read_at (ss_vfs_file_info answers 2). CopyFileW of a lazy file makes a lazy file of the same bytes. */
typedef int (*ss_vfs_lazy_read_fn)(void *ctx, unsigned stream, uint64_t off, void *dst, size_t n);
void ss_vfs_lazy_set_reader(ss_vfs_lazy_read_fn fn, void *ctx);
int ss_vfs_lazy_add_stream(uint64_t logical);
int ss_vfs_put_lazy_file(const uint16_t *wpath, unsigned stream, uint64_t off, uint64_t size, uint32_t attrs, uint64_t filetime);
int ss_vfs_put_dir(const uint16_t *wdir, uint32_t attrs, uint64_t filetime);
uint64_t ss_vfs_lazy_files(uint64_t *bytes);

/* OPFS file nodes have metadata only. The callbacks return 1 on success and 0 on I/O failure.
 * Optional create returns the new ID + 1, 0 for a path not backed by the store, or -1 on failure.
 * A write with replace set starts from an empty stage if no stage exists yet. A truncate is staged the same way: the committed bytes change only when
 * a close with commit publishes the stage, never at a flush, a write or a truncate.
 * Optional close releases the cached access handle and publishes staged bytes only if commit is set; remove deletes the backing file. */
typedef struct {
    int (*read)(void *ctx, unsigned file, uint64_t off, void *dst, size_t n);
    int (*write)(void *ctx, unsigned file, uint64_t off, const void *src, size_t n, int replace);
    int (*truncate)(void *ctx, unsigned file, uint64_t size);
    int (*create)(void *ctx, const uint16_t *path, size_t len);
    int (*flush)(void *ctx, unsigned file);
    int (*close)(void *ctx, unsigned file, int commit);
    int (*remove)(void *ctx, unsigned file);
    int (*open)(void *ctx, unsigned file, uint64_t *size);
    int (*move)(void *ctx, unsigned file, const uint16_t *path, size_t len);
    int (*move_tree)(void *ctx, const uint16_t *old, size_t old_len, const uint16_t *path, size_t len);
} ss_vfs_host_io;
void ss_vfs_host_set_io(const ss_vfs_host_io *io, void *ctx);
/* 0 done; 1 invalid path; 2 directory; 5 a directory component is a file; 7 conflicting file; 8 no host store.
 * Re-registering the same ID refreshes an idle node. An OPFS profile file can supersede an idle profile default. */
int ss_vfs_put_host_file(const uint16_t *wpath, unsigned file, uint64_t size, uint32_t attrs, uint64_t filetime);

/* For ss_ucrt_stdio.c (the CRT fd and FILE layer), on host arguments: ss_vfs_crt_open takes a UTF-16 path of n units (no NUL) and a CreateFileW disposition (1 to 5); app: every write goes to the end;
 * temp: the file is removed at its last close (_O_TEMPORARY and the fopen letter D, FILE_FLAG_DELETE_ON_CLOSE). It returns a file handle, or 0 with *err set to the Win32 error. ss_vfs_crt_read, ss_vfs_crt_write and ss_vfs_crt_seek work on the file pointer of the handle (see ss_vfs_crt_seek for whence); ss_vfs_crt_close
 * returns 1 for a handle that was open, 0 for a handle that is not open or a streamed file whose host refused the publish (ss_vfs_crt_flush is 1, or 0 for the same refusal). The rules of their guest
 * counterparts (ReadFile, WriteFile, SetFilePointerEx, FlushFileBuffers, CloseHandle) apply, with the results documented in ss_vfs.c. */
uint64_t ss_vfs_crt_open(const uint16_t *w, size_t n, unsigned rd, unsigned wr, unsigned app, unsigned disp, unsigned temp, uint32_t *err);
size_t ss_vfs_crt_read(uint64_t h, void *dst, size_t n, uint32_t *err);
size_t ss_vfs_crt_write(uint64_t h, const void *src, size_t n, uint32_t *err);
int64_t ss_vfs_crt_seek(uint64_t h, int64_t off, int whence);
uint64_t ss_vfs_crt_dup(uint64_t h);
uint64_t ss_vfs_crt_handle(uint64_t h);
uint32_t ss_vfs_crt_resize(uint64_t h, uint64_t size);
uint32_t ss_vfs_crt_lock(uint64_t h, uint32_t count, int unlock);
int ss_vfs_crt_flush(uint64_t h);
int ss_vfs_crt_close(uint64_t h);

/* For ss_ucrt_stdio.c (_wstat64i32): the attributes, times (FILETIME ticks) and size of a path (n UTF-16 units, no NUL). 0 found; 2 or 3 missing; 123 invalid name, or a trailing separator on a file (the CRT gets the error, nothing stops); a trailing separator on a directory is 0. */
uint32_t ss_vfs_path_stat(const char *api, const uint16_t *w, size_t n, uint32_t *attrs, uint64_t *ct, uint64_t *at, uint64_t *wt, uint64_t *size);

#endif
