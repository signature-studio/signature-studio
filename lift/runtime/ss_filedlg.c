/* The common item dialog COM model (decision 0178, PROVISIONAL). See ss_filedlg.h for the purpose, the opt-in rule, the vtable orders and the host picker.
 *
 * Sources. Microsoft Learn: IModalWindow::Show (S_OK, HRESULT_FROM_WIN32(ERROR_CANCELLED) when the user cancels), IFileDialog and its methods (SetFileTypes: E_UNEXPECTED if called twice or with
 * FOS_PICKFOLDERS, E_INVALIDARG for a NULL array; SetFileTypeIndex / GetFileTypeIndex: one-based; GetResult / GetResults: only after Show returned a success code or during OnFileOk, otherwise they fail; GetResult
 * fails when several items were chosen; Advise: a cookie that Unadvise takes), FILEOPENDIALOGOPTIONS (FOS_PATHMUSTEXIST 'a default value', FOS_FILEMUSTEXIST 'a default value for the Open dialog'),
 * IFileDialogEvents::OnFileOk (S_OK accepts, S_FALSE refuses and the dialog stays open), IShellItem::GetDisplayName (CoTaskMemFree), GetAttributes (S_OK when the attributes match the mask exactly, S_FALSE
 * otherwise), Compare (S_OK same, S_FALSE different), IShellItemArray::GetItemAt (E_FAIL out of bounds), SHCreateItemFromParsingName, SHGetKnownFolderPath (the path without a trailing backslash, CoTaskMemFree;
 * HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND) for an id not in the table, S-kf-unknown), SIGDN values, SFGAO values. HRESULT values: Common HRESULT Values (S_OK, S_FALSE, E_NOINTERFACE 0x80004002, E_FAIL 0x80004005, E_UNEXPECTED, E_INVALIDARG), COM Error Codes
 * (CLASS_E_NOAGGREGATION 0x80040110), HRESULT_FROM_WIN32(ERROR_CANCELLED = 1223) = 0x800704C7 (System Error Codes + the macro). GUIDs, vtable orders and COMDLG_FILTERSPEC are the SDK headers' (shobjidl.h of
 * mingw-w64 and shobjidl.idl; knownfolders.h): they are not on the Learn pages. What the pages leave open is a choice named S-dlg1-N in docs/0178-filedialog-and-flp-open.md.
 *
 * Objects are host calloc blocks whose first 8 bytes are the address of a static vtable of response-table VAs (a guest `call [vtbl + 8*slot]` reaches ss_dispatch -> the ss_imp_ function of the row). */
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include "ss_test_env.h"
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_com.h"
#include "ss_modules.h"
#include "ss_vfs.h"
#include "ss_callback.h"
#include "ss_ole.h"
#include "ss_filedlg.h"
#include "ss_thread.h"
/* weak: a link without ss_win.c (the unit tests of this file) has no window-API trace (ss_win.c); Issue #1409: the trace of SHGetKnownFolderPath */
int ss_win_api_trace_on(void) __attribute__((weak));

#define HR_E_NOINTERFACE 0x80004002u
#define HR_E_FAIL 0x80004005u
#define HR_CLASS_E_NOAGGREGATION 0x80040110u
#define HR_CANCELLED 0x800704C7u        /* HRESULT_FROM_WIN32(ERROR_CANCELLED) */
#define HR_FILE_NOT_FOUND 0x80070002u   /* HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND): S-dlg1-parse-notfound */
#define HR_E_INVALIDARG 0x80070057u     /* E_INVALIDARG (HRESULT_FROM_WIN32(ERROR_INVALID_PARAMETER)) */
#define HR_INVALID_NAME 0x8007007Bu     /* HRESULT_FROM_WIN32(ERROR_INVALID_NAME) */
#define HR_PATH_NOT_FOUND 0x80070003u   /* HRESULT_FROM_WIN32(ERROR_PATH_NOT_FOUND) */
#define KF_FLAG_CREATE 0x00008000u      /* KNOWN_FOLDER_FLAG (shlobj.h) */
#define CSIDL_FLAG_CREATE 0x00008000u   /* CSIDL_FLAG_* (shlobj.h): the bits above the value, CSIDL_FLAG_MASK */
#define CSIDL_FLAG_MASK 0x0000FF00u
#define SHGFP_TYPE_DEFAULT 1u           /* SHGFP_TYPE_CURRENT is 0 */
/* every KNOWN_FOLDER_FLAG of shlobj.h (the redirection flags share their bits pairwise, as the header does) */
#define KF_FLAGS_STANDARD (0x80000000u | 0x00080000u | 0x00040000u | 0x00020000u | 0x00010000u | 0x00008000u | 0x00004000u | 0x00002000u | 0x00001000u | 0x00000800u | 0x00000400u | 0x00000200u | 0x00000100u)
#define FOS_OVERWRITEPROMPT 0x2u
#define FOS_PICKFOLDERS 0x20u
#define FOS_ALLOWMULTISELECT 0x200u
#define FOS_FILEMUSTEXIST 0x1000u
#define FOS_PATHMUSTEXIST 0x800u
#define FOS_NOREADONLYRETURN 0x8000u
#define FDEOR_ACCEPT 1u   /* FDE_OVERWRITE_RESPONSE: FDEOR_DEFAULT 0, FDEOR_ACCEPT 1, FDEOR_REFUSE 2 */
#define FDEOR_REFUSE 2u
#define SIGDN_NORMALDISPLAY 0x00000000u
#define SIGDN_PARENTRELATIVEPARSING 0x80018001u
#define SIGDN_DESKTOPABSOLUTEPARSING 0x80028000u
#define SIGDN_PARENTRELATIVEEDITING 0x80031001u
#define SIGDN_DESKTOPABSOLUTEEDITING 0x8004c000u
#define SIGDN_FILESYSPATH 0x80058000u
#define SIGDN_URL 0x80068000u
#define SIGDN_PARENTRELATIVE 0x80080001u
#define SFGAO_STREAM 0x00400000u
#define SFGAO_FOLDER 0x20000000u
#define SFGAO_FILESYSTEM 0x40000000u
#define ATTR_DIRECTORY 0x10u

extern const ss_resp_entry ss_resp_table[] __attribute__((weak));
extern const uint64_t ss_resp_count __attribute__((weak));

typedef struct { uint32_t d1; uint16_t d2, d3; uint8_t d4[8]; } guid_t;
static const guid_t CLSID_FileSaveDialog = { 0xc0b4e2f3, 0xba21, 0x4773, { 0x8d, 0xba, 0x33, 0x5e, 0xc9, 0x46, 0xeb, 0x8b } };
static const guid_t IID_IFileSaveDialog = { 0x84bccd23, 0x5fde, 0x4cdb, { 0xae, 0xa4, 0xaf, 0x64, 0xb8, 0x3d, 0x78, 0xab } };
static const guid_t CLSID_FileOpenDialog = { 0xdc1c5a9c, 0xe88a, 0x4dde, { 0xa5, 0xa1, 0x60, 0xf8, 0x2a, 0x20, 0xae, 0xf7 } };
static const guid_t IID_IUnknown = { 0x00000000, 0x0000, 0x0000, { 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46 } };
static const guid_t IID_IModalWindow = { 0xb4db1657, 0x70d7, 0x485e, { 0x8e, 0x3e, 0x6f, 0xcb, 0x5a, 0x5c, 0x18, 0x02 } };
static const guid_t IID_IFileDialog = { 0x42f85136, 0xdb7e, 0x439c, { 0x85, 0xf1, 0xe4, 0x07, 0x5d, 0x13, 0x5f, 0xc8 } };
static const guid_t IID_IFileOpenDialog = { 0xd57c7288, 0xd4ad, 0x4768, { 0xbe, 0x02, 0x9d, 0x96, 0x95, 0x32, 0xd9, 0x60 } };
static const guid_t IID_IShellItem = { 0x43826d1e, 0xe718, 0x42ee, { 0xbc, 0x55, 0xa1, 0xe2, 0x61, 0xc3, 0x7b, 0xfe } };
static const guid_t IID_IShellItemArray = { 0xb63ea76d, 0x1f85, 0x456f, { 0xa1, 0x9c, 0x48, 0x15, 0x9e, 0xfa, 0x85, 0x8b } };
static const guid_t IID_IFileDialogCustomize = { 0xe6fdd21a, 0x163f, 0x4975, { 0x9c, 0x8c, 0xa6, 0x9f, 0x1b, 0xa3, 0x70, 0x34 } };
/* The known folders (Issue #3044): the KNOWNFOLDERID values of knownfolders.h (the GUIDs; the Learn KNOWNFOLDERID page gives the names) with their paths in the virtual session. The paths of
 * Profile, Documents, Desktop, Downloads, AppData, the Program Files folders (decision 0183: ProgramFiles and ProgramFilesX64 are C:\Program Files, ProgramFilesX86 is C:\Program Files (x86)) and ProgramData
 * (decision 0126 S-commonappdata; Serum 2 asks for it, decision 0165) are the ones of ss_env.c where that file gives them. The rest are the Windows 10 and 11 layout of the same profile (a choice without a source: the
 * Learn pages name the folders but give their paths only in places; SystemX86 is the 64-bit layout's C:\Windows\SysWOW64). The paths have no trailing backslash (Learn).
 * The csidl column is the CSIDL value of the folder (shlobj.h; the Learn CSIDL page gives its KNOWNFOLDERID), 0 when the folder has none. SHGetFolderPathW/A, SHGetSpecialFolderPathW and SHGetSpecialFolderLocation read this table
 * by csidl, SHGetKnownFolderPath by the GUID, so every API answers the same path for the same folder. */
typedef struct { guid_t id; uint32_t csidl; const char *path; } known_folder;
static const known_folder known_folders[] = {
    { { 0xb4bfcc3a, 0xdb2c, 0x424c, { 0xb0, 0x29, 0x7f, 0xe9, 0x9a, 0x87, 0xc6, 0x41 } }, 0x0010, SS_VIRTUAL_USER_PROFILE_DIR "\\Desktop" },
    { { 0xfdd39ad0, 0x238f, 0x46af, { 0xad, 0xb4, 0x6c, 0x85, 0x48, 0x03, 0x69, 0xc7 } }, 0x0005, SS_VIRTUAL_USER_PROFILE_DIR "\\Documents" },
    { { 0x374de290, 0x123f, 0x4565, { 0x91, 0x64, 0x39, 0xc4, 0x92, 0x5e, 0x46, 0x7b } }, 0, SS_VIRTUAL_USER_PROFILE_DIR "\\Downloads" },
    { { 0x5e6c858f, 0x0e22, 0x4760, { 0x9a, 0xfe, 0xea, 0x33, 0x17, 0xb6, 0x71, 0x73 } }, 0x0028, SS_VIRTUAL_USER_PROFILE_DIR },
    { { 0x1777f761, 0x68ad, 0x4d8a, { 0x87, 0xbd, 0x30, 0xb7, 0x59, 0xfa, 0x33, 0xdd } }, 0x0006, SS_VIRTUAL_USER_PROFILE_DIR "\\Favorites" },
    { { 0x56784854, 0xc6cb, 0x462b, { 0x81, 0x69, 0x88, 0xe3, 0x50, 0xac, 0xb8, 0x82 } }, 0, SS_VIRTUAL_USER_PROFILE_DIR "\\Contacts" },
    { { 0x7d1d3a04, 0xdebb, 0x4115, { 0x95, 0xcf, 0x2f, 0x29, 0xda, 0x29, 0x20, 0xda } }, 0, SS_VIRTUAL_USER_PROFILE_DIR "\\Searches" },
    { { 0xbfb9d5e0, 0xc6a9, 0x404c, { 0xb2, 0xb2, 0xae, 0x6d, 0xb6, 0xaf, 0x49, 0x68 } }, 0, SS_VIRTUAL_USER_PROFILE_DIR "\\Links" },
    { { 0x4c5c32ff, 0xbb9d, 0x43b0, { 0xb5, 0xb4, 0x2d, 0x72, 0xe5, 0x4e, 0xaa, 0xa4 } }, 0, SS_VIRTUAL_USER_PROFILE_DIR "\\Saved Games" },
    { { 0x4bd8d571, 0x6d19, 0x48d3, { 0xbe, 0x97, 0x42, 0x22, 0x20, 0x08, 0x0e, 0x43 } }, 0x000d, SS_VIRTUAL_USER_PROFILE_DIR "\\Music" },
    { { 0x33e28130, 0x4e1e, 0x4676, { 0x83, 0x5a, 0x98, 0x39, 0x5c, 0x3b, 0xc3, 0xbb } }, 0x0027, SS_VIRTUAL_USER_PROFILE_DIR "\\Pictures" },
    { { 0x18989b1d, 0x99b5, 0x455b, { 0x84, 0x1c, 0xab, 0x7c, 0x74, 0xe4, 0xdd, 0xfc } }, 0x000e, SS_VIRTUAL_USER_PROFILE_DIR "\\Videos" },
    { { 0xde92c1c7, 0x837f, 0x4f69, { 0xa3, 0xbb, 0x86, 0xe6, 0x31, 0x20, 0x4a, 0x23 } }, 0, SS_VIRTUAL_USER_PROFILE_DIR "\\Music\\Playlists" },
    { { 0xdfdf76a2, 0xc82a, 0x4d63, { 0x90, 0x6a, 0x56, 0x44, 0xac, 0x45, 0x73, 0x85 } }, 0, "C:\\Users\\Public" },
    { { 0xc4aa340d, 0xf20f, 0x4863, { 0xaf, 0xef, 0xf8, 0x7e, 0xf2, 0xe6, 0xba, 0x25 } }, 0x0019, "C:\\Users\\Public\\Desktop" },
    { { 0xed4824af, 0xdce4, 0x45a8, { 0x81, 0xe2, 0xfc, 0x79, 0x65, 0x08, 0x36, 0x34 } }, 0x002e, "C:\\Users\\Public\\Documents" },
    { { 0x3d644c9b, 0x1fb8, 0x4f30, { 0x9b, 0x45, 0xf6, 0x70, 0x23, 0x5f, 0x79, 0xc0 } }, 0, "C:\\Users\\Public\\Downloads" },
    { { 0x3214fab5, 0x9757, 0x4298, { 0xbb, 0x61, 0x92, 0xa9, 0xde, 0xaa, 0x44, 0xff } }, 0x0035, "C:\\Users\\Public\\Music" },
    { { 0xb6ebfb86, 0x6907, 0x413c, { 0x9a, 0xf7, 0x4f, 0xc2, 0xab, 0xf0, 0x7c, 0xc5 } }, 0x0036, "C:\\Users\\Public\\Pictures" },
    { { 0x2400183a, 0x6185, 0x49fb, { 0xa2, 0xd8, 0x4a, 0x39, 0x2a, 0x60, 0x2b, 0xa3 } }, 0x0037, "C:\\Users\\Public\\Videos" },
    { { 0x3eb685db, 0x65f9, 0x4cf6, { 0xa0, 0x3a, 0xe3, 0xef, 0x65, 0x72, 0x9f, 0x3d } }, 0x001a, SS_VIRTUAL_APPDATA_DIR },
    { { 0xf1b32785, 0x6fba, 0x4fcf, { 0x9d, 0x55, 0x7b, 0x8e, 0x7f, 0x15, 0x70, 0x91 } }, 0x001c, SS_VIRTUAL_LOCALAPPDATA_DIR },
    { { 0xa520a1a4, 0x1780, 0x4ff6, { 0xbd, 0x18, 0x16, 0x73, 0x43, 0xc5, 0xaf, 0x16 } }, 0, SS_VIRTUAL_USER_PROFILE_DIR "\\AppData\\LocalLow" },
    { { 0x2b0f765d, 0xc0e9, 0x4171, { 0x90, 0x8e, 0x08, 0xa6, 0x11, 0xb8, 0x4f, 0xf6 } }, 0x0021, SS_VIRTUAL_LOCALAPPDATA_DIR "\\Microsoft\\Windows\\INetCookies" },
    { { 0x352481e8, 0x33be, 0x4251, { 0xba, 0x85, 0x60, 0x07, 0xca, 0xed, 0xcf, 0x9d } }, 0x0020, SS_VIRTUAL_LOCALAPPDATA_DIR "\\Microsoft\\Windows\\INetCache" },
    { { 0xd9dc8a3b, 0xb784, 0x432e, { 0xa7, 0x81, 0x5a, 0x11, 0x30, 0xa7, 0x59, 0x63 } }, 0x0022, SS_VIRTUAL_LOCALAPPDATA_DIR "\\Microsoft\\Windows\\History" },
    { { 0xae50c081, 0xebd2, 0x438a, { 0x86, 0x55, 0x8a, 0x09, 0x2e, 0x34, 0x98, 0x7a } }, 0x0008, SS_VIRTUAL_APPDATA_DIR "\\Microsoft\\Windows\\Recent" },
    { { 0x8983036c, 0x27c0, 0x404b, { 0x8f, 0x08, 0x10, 0x2d, 0x10, 0xdc, 0xfd, 0x74 } }, 0x0009, SS_VIRTUAL_APPDATA_DIR "\\Microsoft\\Windows\\SendTo" },
    { { 0xc5abbf53, 0xe17f, 0x4121, { 0x89, 0x00, 0x86, 0x62, 0x6f, 0xc2, 0xc9, 0x73 } }, 0x0013, SS_VIRTUAL_APPDATA_DIR "\\Microsoft\\Windows\\Network Shortcuts" },
    { { 0x9274bd8d, 0xcfd1, 0x41c3, { 0xb3, 0x5e, 0xb1, 0x3f, 0x55, 0xa7, 0x58, 0xf4 } }, 0x001b, SS_VIRTUAL_APPDATA_DIR "\\Microsoft\\Windows\\Printer Shortcuts" },
    { { 0xa63293e8, 0x664e, 0x48db, { 0xa0, 0x79, 0xdf, 0x75, 0x9e, 0x05, 0x09, 0xf7 } }, 0x0015, SS_VIRTUAL_APPDATA_DIR "\\Microsoft\\Windows\\Templates" },
    { { 0x625b53c3, 0xab48, 0x4ec1, { 0xba, 0x1f, 0xa1, 0xef, 0x41, 0x46, 0xfc, 0x19 } }, 0x000b, SS_VIRTUAL_APPDATA_DIR "\\Microsoft\\Windows\\Start Menu" },
    { { 0xa77f5d77, 0x2e2b, 0x44c3, { 0xa6, 0xa2, 0xab, 0xa6, 0x01, 0x05, 0x4a, 0x51 } }, 0x0002, SS_VIRTUAL_APPDATA_DIR "\\Microsoft\\Windows\\Start Menu\\Programs" },
    { { 0xb97d20bb, 0xf46a, 0x4c97, { 0xba, 0x10, 0x5e, 0x36, 0x08, 0x43, 0x08, 0x54 } }, 0x0007, SS_VIRTUAL_APPDATA_DIR "\\Microsoft\\Windows\\Start Menu\\Programs\\Startup" },
    { { 0x724ef170, 0xa42d, 0x4fef, { 0x9f, 0x26, 0xb6, 0x0e, 0x84, 0x6f, 0xba, 0x4f } }, 0x0030, SS_VIRTUAL_APPDATA_DIR "\\Microsoft\\Windows\\Start Menu\\Programs\\Administrative Tools" },
    { { 0x5cd7aee2, 0x2219, 0x4a67, { 0xb8, 0x5d, 0x6c, 0x9c, 0xe1, 0x56, 0x60, 0xcb } }, 0, SS_VIRTUAL_LOCALAPPDATA_DIR "\\Programs" },
    { { 0x905e63b6, 0xc1bf, 0x494e, { 0xb2, 0x9c, 0x65, 0xb7, 0x32, 0xd3, 0xd2, 0x1a } }, 0x0026, SS_VIRTUAL_PROGRAM_FILES_DIR },
    { { 0x6d809377, 0x6af0, 0x444b, { 0x89, 0x57, 0xa3, 0x77, 0x3f, 0x02, 0x20, 0x0e } }, 0, SS_VIRTUAL_PROGRAM_FILES_DIR },
    { { 0x7c5a40ef, 0xa0fb, 0x4bfc, { 0x87, 0x4a, 0xc0, 0xf2, 0xe0, 0xb9, 0xfa, 0x8e } }, 0x002a, "C:\\Program Files (x86)" },
    { { 0xf7f1ed05, 0x9f6d, 0x47a2, { 0xaa, 0xae, 0x29, 0xd3, 0x17, 0xc6, 0xf0, 0x66 } }, 0x002b, SS_VIRTUAL_COMMON_FILES_DIR },
    { { 0x6365d5a7, 0x0f0d, 0x45e5, { 0x87, 0xf6, 0x0d, 0xa5, 0x6b, 0x6a, 0x4f, 0x7d } }, 0, SS_VIRTUAL_COMMON_FILES_DIR },
    { { 0xde974d24, 0xd9c6, 0x4d3e, { 0xbf, 0x91, 0xf4, 0x45, 0x51, 0x20, 0xb9, 0x17 } }, 0x002c, "C:\\Program Files (x86)\\Common Files" },
    { { 0x62ab5d82, 0xfdc1, 0x4dc3, { 0xa9, 0xdd, 0x07, 0x0d, 0x1d, 0x49, 0x5d, 0x97 } }, 0x0023, SS_VIRTUAL_COMMON_APPDATA_DIR },
    { { 0xa4115719, 0xd62e, 0x491d, { 0xaa, 0x7c, 0xe7, 0x4b, 0x8b, 0xe3, 0xb0, 0x67 } }, 0x0016, SS_VIRTUAL_COMMON_APPDATA_DIR "\\Microsoft\\Windows\\Start Menu" },
    { { 0x0139d44e, 0x6afe, 0x49f2, { 0x86, 0x90, 0x3d, 0xaf, 0xca, 0xe6, 0xff, 0xb8 } }, 0x0017, SS_VIRTUAL_COMMON_APPDATA_DIR "\\Microsoft\\Windows\\Start Menu\\Programs" },
    { { 0x82a5ea35, 0xd9cd, 0x47c5, { 0x96, 0x29, 0xe1, 0x5d, 0x2f, 0x71, 0x4e, 0x6e } }, 0x0018, SS_VIRTUAL_COMMON_APPDATA_DIR "\\Microsoft\\Windows\\Start Menu\\Programs\\StartUp" },
    { { 0xb94237e7, 0x57ac, 0x4347, { 0x91, 0x51, 0xb0, 0x8c, 0x6c, 0x32, 0xd1, 0xf7 } }, 0x002d, SS_VIRTUAL_COMMON_APPDATA_DIR "\\Microsoft\\Windows\\Templates" },
    { { 0xd0384e7d, 0xbac3, 0x4797, { 0x8f, 0x14, 0xcb, 0xa2, 0x29, 0xb3, 0x92, 0xb5 } }, 0x002f, SS_VIRTUAL_COMMON_APPDATA_DIR "\\Microsoft\\Windows\\Start Menu\\Programs\\Administrative Tools" },
    { { 0xfd228cb7, 0xae11, 0x4ae3, { 0x86, 0x4c, 0x16, 0xf3, 0x91, 0x0a, 0xb8, 0xfe } }, 0x0014, SS_VIRTUAL_WINDOWS_DIR "\\Fonts" },
    { { 0xf38bf404, 0x1d43, 0x42f2, { 0x93, 0x05, 0x67, 0xde, 0x0b, 0x28, 0xfc, 0x23 } }, 0x0024, SS_VIRTUAL_WINDOWS_DIR },
    { { 0x1ac14e77, 0x02e7, 0x4e5d, { 0xb7, 0x44, 0x2e, 0xb1, 0xae, 0x51, 0x98, 0xb7 } }, 0x0025, SS_VIRTUAL_SYSTEM_DIR },
    { { 0xd65231b0, 0xb2f1, 0x4857, { 0xa4, 0xce, 0xa8, 0xe7, 0xc6, 0xea, 0x7d, 0x27 } }, 0x0029, "C:\\Windows\\SysWOW64" },
    { { 0x8ad10c31, 0x2adb, 0x4296, { 0xa8, 0xf7, 0xe4, 0x70, 0x12, 0x32, 0xc9, 0x72 } }, 0x0038, SS_VIRTUAL_WINDOWS_DIR "\\Resources" },
};

static void guid_read(uint64_t a, guid_t *g)
{
    uint8_t b[16];
    unsigned i;

    for (i = 0; i < 16; i++) b[i] = (uint8_t)ss_ld(a + i, 1);
    memcpy(g, b, 16);
}
static int guid_eq(const guid_t *a, const guid_t *b) { return memcmp(a, b, sizeof *a) == 0; }
static void guid_text(const guid_t *g, char *out)
{
    snprintf(out, 40, "{%08X-%04X-%04X-%02X%02X-%02X%02X%02X%02X%02X%02X}", g->d1, g->d2, g->d3, g->d4[0], g->d4[1], g->d4[2], g->d4[3], g->d4[4], g->d4[5], g->d4[6], g->d4[7]);
}

static char *w2a(const uint16_t *w, char *buf, size_t cap)
{
    size_t i = 0;

    if (w == NULL) { snprintf(buf, cap, "(null)"); return buf; }
    for (; w[i] != 0 && i + 1 < cap; i++) buf[i] = w[i] < 0x80 ? (char)w[i] : '?';
    buf[i] = '\0';
    return buf;
}

/* ---- wide-string helpers ---- */
static uint16_t *wdup(const uint16_t *s, size_t n)
{
    uint16_t *d = malloc((n + 1) * sizeof *d);

    if (d == NULL) ss_stop("filedlg", "out of memory");
    if (n) memcpy(d, s, n * sizeof *d);
    d[n] = 0;
    return d;
}
static uint16_t *wdup_guest(const char *api, uint64_t g)
{
    size_t n;

    return g == 0 ? NULL : ss_w_read_alloc(api, g, 32768, &n);
}
static uint16_t *wdup_utf8(const char *s)
{
    size_t n = strlen(s), k = 0, i;
    uint16_t *d = malloc((n + 1) * sizeof *d);

    if (d == NULL) ss_stop("filedlg", "out of memory");
    for (i = 0; i < n;) {
        unsigned char c = (unsigned char)s[i];
        uint32_t cp;
        unsigned extra;

        if (c < 0x80) { cp = c; extra = 0; } else if ((c >> 5) == 6) { cp = c & 0x1f; extra = 1; } else if ((c >> 4) == 14) { cp = c & 0x0f; extra = 2; } else if ((c >> 3) == 30) { cp = c & 7; extra = 3; } else ss_stop("filedlg", "the picker's path is not UTF-8");
        i++;
        while (extra--) { if (i >= n || ((unsigned char)s[i] & 0xc0) != 0x80) ss_stop("filedlg", "the picker's path is not UTF-8"); cp = (cp << 6) | ((unsigned char)s[i++] & 0x3f); }
        if (cp >= 0x10000) { cp -= 0x10000; d[k++] = (uint16_t)(0xd800 + (cp >> 10)); d[k++] = (uint16_t)(0xdc00 + (cp & 0x3ff)); } else d[k++] = (uint16_t)cp;
    }
    d[k] = 0;
    return d;
}

/* ---- the virtual volume: GetFileAttributesW through the guest-facing stub ---- */
static uint32_t vfs_attrs(const uint16_t *w)
{
    uint64_t save[6] = { R[0], R[1], R[2], R[8], R[9], R[4] };
    uint32_t a;

    R[1] = (uint64_t)(uintptr_t)w;
    ss_imp_GetFileAttributesW();
    a = (uint32_t)R[0];
    R[0] = save[0]; R[1] = save[1]; R[2] = save[2]; R[8] = save[3]; R[9] = save[4]; R[4] = save[5];
    return a;
}

/* CoTaskMemAlloc through the guest-facing stub, so that the guest's CoTaskMemFree frees it */
static uint64_t task_alloc(size_t bytes)
{
    uint64_t save[3] = { R[0], R[1], R[4] }, p;

    R[1] = bytes;
    ss_imp_CoTaskMemAlloc();
    p = R[0];
    R[0] = save[0]; R[1] = save[1]; R[4] = save[2];
    if (p == 0) ss_stop("filedlg", "CoTaskMemAlloc returned NULL");
    return p;
}
static uint64_t task_wstr(const uint16_t *s, size_t n)
{
    uint64_t p = task_alloc((n + 1) * 2);

    ss_w_write(p, s, n + 1);
    return p;
}

/* ---- object model ---- */
enum { K_DIALOG = 1, K_ITEM = 2, K_ARRAY = 3, K_CUSTOM = 4 };
#define OBJ_MAGIC 0x444C4731u   /* 'DLG1' */
#define MAX_SINKS 4u

enum { C_MENU = 1, C_BUTTON, C_COMBO, C_RADIO, C_CHECK, C_EDIT, C_SEP, C_TEXT, C_GROUP, C_OPENDROP };
typedef struct { uint32_t id, state; uint16_t *label; } citem;
typedef struct {
    uint32_t id; int type; uint32_t state; uint16_t *label, *text; int checked, prominent;
    citem *items; unsigned nitems, cap; uint32_t selected; int has_selected;
} ctl;
#define CDCS_ENABLEDVISIBLE 3u   /* the default state of every control and item: 'enabled and visible' (the Add* pages) */

typedef struct obj {
    uint64_t vtbl;              /* must stay first: the guest reads it */
    uint32_t magic, kind, refs;
    struct obj *owner;          /* K_CUSTOM: the dialog whose IFileDialogCustomize interface this is (references are counted on the owner) */
    struct obj *custom;         /* K_DIALOG: its IFileDialogCustomize sub-object, created at the first QueryInterface (COM identity: the same pointer every time) */
    /* K_ITEM */
    uint16_t *path;             /* UTF-16 guest path, no trailing backslash except "C:\" */
    /* K_ARRAY */
    struct obj **items; unsigned nitems;
    /* K_DIALOG */
    uint32_t options, opt_set;
    int types_set; unsigned nfilters; uint16_t *fname[SS_FILEDLG_MAX_FILTERS], *fspec[SS_FILEDLG_MAX_FILTERS];
    uint32_t type_index;
    uint16_t *title, *ok_label, *name_label, *file_name, *default_ext;
    struct obj *folder, *default_folder;
    uint64_t sink[MAX_SINKS]; uint32_t cookie[MAX_SINKS];
    uint32_t next_cookie;
    unsigned nplaces;
    guid_t client_guid; int has_client_guid;
    int shown, result_ok;
    int save;                   /* K_DIALOG: 1 = created from CLSID_FileSaveDialog (decision 0188): IFileSaveDialog vtable, Save defaults */
    struct obj **results; unsigned nresults;
    ctl *ctls; unsigned nctls, ctl_cap; int group_depth;   /* IFileDialogCustomize controls */
} obj;

static unsigned live_objects;
unsigned ss_filedlg_live_objects(void) { return live_objects; }

static uint64_t vt_dialog[29], vt_item[8], vt_array[10], vt_custom[30], vt_save[32];
static int vt_ready, vt_save_ready;

static uint64_t row_va(const char *api, const char *name)
{
    uint64_t i;

    if (ss_resp_table != NULL)
        for (i = 0; i < ss_resp_count; i++)
            if (strcmp(ss_resp_table[i].dll, "shell32.dll") == 0 && strcmp(ss_resp_table[i].name, name) == 0) return ss_resp_table[i].va;
    ss_stop(api, "the response table has no row for a method of the file dialog model (decision 0178: build with harness/seeds/dlg1-imports.txt)");
}
static int rows_present(void)
{
    uint64_t i;

    if (ss_resp_table == NULL) return 0;
    for (i = 0; i < ss_resp_count; i++)
        if (strcmp(ss_resp_table[i].dll, "shell32.dll") == 0 && strcmp(ss_resp_table[i].name, "IFileOpenDialog::Show") == 0) return 1;
    return 0;
}
static void vt_init(const char *api)
{
    static const char *dm[] = { "Show", "SetFileTypes", "SetFileTypeIndex", "GetFileTypeIndex", "Advise", "Unadvise", "SetOptions", "GetOptions", "SetDefaultFolder", "SetFolder", "GetFolder",
        "GetCurrentSelection", "SetFileName", "GetFileName", "SetTitle", "SetOkButtonLabel", "SetFileNameLabel", "GetResult", "AddPlace", "SetDefaultExtension", "Close", "SetClientGuid",
        "ClearClientData", "SetFilter", "GetResults", "GetSelectedItems" };
    static const char *im[] = { "BindToHandler", "GetParent", "GetDisplayName", "GetAttributes", "Compare" };
    static const char *am[] = { "BindToHandler", "GetPropertyStore", "GetPropertyDescriptionList", "GetAttributes", "GetCount", "GetItemAt", "EnumItems" };
    char nm[96];
    unsigned i;

    if (vt_ready) return;
    static const char *cm[] = { "EnableOpenDropDown", "AddMenu", "AddPushButton", "AddComboBox", "AddRadioButtonList", "AddCheckButton", "AddEditBox", "AddSeparator", "AddText", "SetControlLabel",
        "GetControlState", "SetControlState", "GetEditBoxText", "SetEditBoxText", "GetCheckButtonState", "SetCheckButtonState", "AddControlItem", "RemoveControlItem", "RemoveAllControlItems",
        "GetControlItemState", "SetControlItemState", "GetSelectedControlItem", "SetSelectedControlItem", "StartVisualGroup", "EndVisualGroup", "MakeProminent", "SetControlItemText" };
    vt_dialog[0] = vt_item[0] = vt_array[0] = vt_custom[0] = row_va(api, "ShellObj::QueryInterface");
    vt_dialog[1] = vt_item[1] = vt_array[1] = vt_custom[1] = row_va(api, "ShellObj::AddRef");
    vt_dialog[2] = vt_item[2] = vt_array[2] = vt_custom[2] = row_va(api, "ShellObj::Release");
    for (i = 0; i < 26; i++) { snprintf(nm, sizeof nm, "IFileOpenDialog::%s", dm[i]); vt_dialog[3 + i] = row_va(api, nm); }
    for (i = 0; i < 5; i++) { snprintf(nm, sizeof nm, "IShellItem::%s", im[i]); vt_item[3 + i] = row_va(api, nm); }
    for (i = 0; i < 7; i++) { snprintf(nm, sizeof nm, "IShellItemArray::%s", am[i]); vt_array[3 + i] = row_va(api, nm); }
    for (i = 0; i < 27; i++) { snprintf(nm, sizeof nm, "IFileDialogCustomize::%s", cm[i]); vt_custom[3 + i] = row_va(api, nm); }
    vt_ready = 1;
}

static int save_rows_present(void)
{
    uint64_t i;

    if (ss_resp_table == NULL) return 0;
    for (i = 0; i < ss_resp_count; i++)
        if (strcmp(ss_resp_table[i].dll, "shell32.dll") == 0 && strcmp(ss_resp_table[i].name, "IFileSaveDialog::SetSaveAsItem") == 0) return 1;
    return 0;
}
/* IFileSaveDialog = the 27 slots of IFileDialog (IUnknown 0-2, Show 3, IFileDialog 4-26: the same rows as IFileOpenDialog) + SetSaveAsItem 27, SetProperties 28, SetCollectedProperties 29, GetProperties 30,
 * ApplyProperties 31 (decision 0188; tables/vtbl-order-check.txt) */
static void vt_save_init(const char *api)
{
    static const char *sm[] = { "SetSaveAsItem", "SetProperties", "SetCollectedProperties", "GetProperties", "ApplyProperties" };
    char nm[96];
    unsigned i;

    if (vt_save_ready) return;
    vt_init(api);
    memcpy(vt_save, vt_dialog, 27 * sizeof vt_save[0]);
    for (i = 0; i < 5; i++) { snprintf(nm, sizeof nm, "IFileSaveDialog::%s", sm[i]); vt_save[27 + i] = row_va(api, nm); }
    vt_save_ready = 1;
}

static obj *obj_new(const char *api, unsigned kind)
{
    obj *o;

    vt_init(api);
    o = calloc(1, sizeof *o);
    if (o == NULL) ss_stop(api, "out of memory");
    o->magic = OBJ_MAGIC;
    o->kind = kind;
    o->refs = 1;
    o->vtbl = (uint64_t)(uintptr_t)(kind == K_DIALOG ? vt_dialog : kind == K_ITEM ? vt_item : kind == K_CUSTOM ? vt_custom : vt_array);
    live_objects++;
    return o;
}

/* `this` of a method: it must be an object of the model with the expected kind */
static obj *self(const char *api, unsigned kind)
{
    obj *o = (obj *)(uintptr_t)R[1];

    if (o == NULL || o->magic != OBJ_MAGIC || o->kind != kind) ss_stop(api, "`this` is not an object of the file dialog model of the expected interface");
    return o;
}
/* an interface pointer that the guest passes in: it must be one of ours (the guest cannot implement IShellItem for this) */
static obj *foreign(const char *api, uint64_t p, unsigned kind)
{
    obj *o = (obj *)(uintptr_t)p;

    if (o == NULL || ss_ld(p + 8, 4) != OBJ_MAGIC || o->magic != OBJ_MAGIC || o->kind != kind) ss_stop(api, "the interface pointer is not an object of this model (a guest-implemented IShellItem is not supported)");
    return o;
}

static void com_release_guest(uint64_t o)
{
    uint64_t vt = ss_ld(o, 8), fn = ss_ld(vt + 16, 8);

    ss_call_guest(fn, o, 0, 0, 0);
}
static void com_addref_guest(uint64_t o)
{
    uint64_t vt = ss_ld(o, 8), fn = ss_ld(vt + 8, 8);

    ss_call_guest(fn, o, 0, 0, 0);
}

static void obj_free(obj *o);
static void obj_release_internal(obj *o)
{
    if (o == NULL) return;
    if (o->refs == 0) ss_stop("filedlg", "internal reference count underflow");
    if (--o->refs == 0) obj_free(o);
}
static void free_results(obj *d)
{
    unsigned i;

    for (i = 0; i < d->nresults; i++) obj_release_internal(d->results[i]);
    free(d->results);
    d->results = NULL;
    d->nresults = 0;
}
static void obj_free(obj *o)
{
    unsigned i;

    switch (o->kind) {
    case K_ITEM: free(o->path); break;
    case K_ARRAY: for (i = 0; i < o->nitems; i++) obj_release_internal(o->items[i]); free(o->items); break;
    case K_DIALOG:
        for (i = 0; i < o->nfilters; i++) { free(o->fname[i]); free(o->fspec[i]); }
        free(o->title); free(o->ok_label); free(o->name_label); free(o->file_name); free(o->default_ext);
        obj_release_internal(o->folder); obj_release_internal(o->default_folder);
        for (i = 0; i < MAX_SINKS; i++) if (o->sink[i] != 0) com_release_guest(o->sink[i]);
        free_results(o);
        if (o->custom != NULL) { o->custom->magic = 0; free(o->custom); o->custom = NULL; live_objects--; }
        for (i = 0; i < o->nctls; i++) {
            unsigned k;

            free(o->ctls[i].label); free(o->ctls[i].text);
            for (k = 0; k < o->ctls[i].nitems; k++) free(o->ctls[i].items[k].label);
            free(o->ctls[i].items);
        }
        free(o->ctls);
        break;
    case K_CUSTOM: ss_stop("filedlg", "internal error: a sub-object is freed with its owner");
    }
    o->magic = 0;
    free(o);
    live_objects--;
}

static obj *item_new(const char *api, const uint16_t *path, size_t n)
{
    obj *o = obj_new(api, K_ITEM);

    o->path = wdup(path, n);
    return o;
}
static const uint16_t *base_name(const uint16_t *p)
{
    const uint16_t *b = p, *q;

    for (q = p; *q; q++) if (*q == '\\') b = q + 1;
    return b;
}
/* The folder part of a drive-absolute guest path: the text before its last '\' (C:\dir\a.txt gives C:\dir), and the root keeps its '\' (C:\a.txt gives C:\). */
static size_t folder_len(const uint16_t *p)
{
    size_t pn = (size_t)(base_name(p) - p);

    return pn > 3 ? pn - 1 : pn;
}

/* ---- IUnknown (one set of rows for all three kinds) ---- */
static int iid_is_save(const guid_t *g, unsigned kind, int save)
{
    if (guid_eq(g, &IID_IUnknown)) return 1;
    if (kind == K_DIALOG) return guid_eq(g, &IID_IModalWindow) || guid_eq(g, &IID_IFileDialog) || guid_eq(g, save ? &IID_IFileSaveDialog : &IID_IFileOpenDialog);
    if (kind == K_ITEM) return guid_eq(g, &IID_IShellItem);
    return guid_eq(g, &IID_IShellItemArray);
}

void ss_imp_ShellObj_QueryInterface(void)
{
    static const char api[] = "ShellObj::QueryInterface";
    obj *o = (obj *)(uintptr_t)R[1];
    uint64_t riid = R[2], ppv = R[8];
    guid_t g;
    char t[40];

    if (o == NULL || o->magic != OBJ_MAGIC) ss_stop(api, "`this` is not an object of the file dialog model");
    if (riid == 0 || ppv == 0) {
        R[0] = 0x80004003u; /* E_POINTER */
        return;
    }
    guid_read(riid, &g);
    guid_text(&g, t);
    if (o->kind == K_CUSTOM) o = o->owner;   /* every interface of the dialog answers for the same object */
    if (o->kind == K_DIALOG && guid_eq(&g, &IID_IFileDialogCustomize)) {
        if (o->custom == NULL) {
            obj *c = obj_new(api, K_CUSTOM);

            c->owner = o;
            o->custom = c;
        }
        o->refs++;   /* the references of the sub-object are counted on the dialog */
        ss_st(ppv, 8, (uint64_t)(uintptr_t)o->custom);
        R[0] = SS_HR_S_OK;
        return;
    }
    if (iid_is_save(&g, o->kind, o->save)) {
        o->refs++;
        ss_st(ppv, 8, (uint64_t)(uintptr_t)o);
        R[0] = SS_HR_S_OK;
        return;
    }
    /* COM spec: unsupported interface returns E_NOINTERFACE and sets *ppvObject = NULL. */
    ss_st(ppv, 8, 0);
    ss_warn(api, 0x80004002u);
    R[0] = 0x80004002u; /* E_NOINTERFACE */
}
void ss_imp_ShellObj_AddRef(void)
{
    static const char api[] = "ShellObj::AddRef";
    obj *o = (obj *)(uintptr_t)R[1];

    if (o == NULL || o->magic != OBJ_MAGIC) ss_stop(api, "`this` is not an object of the file dialog model");
    if (o->kind == K_CUSTOM) o = o->owner;
    o->refs++;
    R[0] = o->refs;
}
void ss_imp_ShellObj_Release(void)
{
    static const char api[] = "ShellObj::Release";
    obj *o = (obj *)(uintptr_t)R[1];
    uint32_t r;

    if (o == NULL || o->magic != OBJ_MAGIC) ss_stop(api, "`this` is not an object of the file dialog model");
    if (o->kind == K_CUSTOM) o = o->owner;
    if (o->refs == 0) ss_stop(api, "no reference outstanding");
    r = --o->refs;
    if (r == 0) obj_free(o);
    R[0] = r;
}

/* ---- IFileDialogCustomize: the controls the guest adds to the dialog ----
 * The real dialog has this interface and the engine uses it (decision 0178: File -> Open... calls AddMenu first). The model keeps the controls (type, label, items, state, selection) so that the guest's
 * calls are answered as the pages say and the request that Show hands to the picker can show them; nothing is drawn (the dialog has no window here). Pages: IFileDialogCustomize::AddMenu / AddPushButton /
 * AddComboBox / AddRadioButtonList / AddCheckButton / AddEditBox / AddSeparator / AddText / SetControlLabel / Get-SetControlState / Get-SetEditBoxText / Get-SetCheckButtonState / AddControlItem /
 * RemoveControlItem / RemoveAllControlItems / Get-SetControlItemState / Get-SetSelectedControlItem / StartVisualGroup / EndVisualGroup / MakeProminent / SetControlItemText / EnableOpenDropDown: they all say
 * 'S_OK, otherwise an HRESULT error code' without naming one. What a page leaves open (an id that is already used or unknown, a call on a menu where the page forbids it, a selection nobody made) stops by
 * name (S-dlg1-custom); the default state of a control and an item is 'enabled and visible' (CDCS_ENABLEDVISIBLE = 3, the Add* pages' remark). */
static void set_str(uint16_t **slot, uint64_t g, const char *api);
static obj *cdlg(const char *api)
{
    obj *c = self(api, K_CUSTOM);

    return c->owner;
}
static ctl *ctl_find(obj *d, uint32_t id)
{
    unsigned i;

    for (i = 0; i < d->nctls; i++) if (d->ctls[i].id == id) return &d->ctls[i];
    return NULL;
}
static ctl *ctl_get(const char *api, obj *d, uint32_t id)
{
    ctl *c = ctl_find(d, id);
    char why[120];

    if (c == NULL) { snprintf(why, sizeof why, "control id %u does not exist: the page names no HRESULT for it (S-dlg1-custom)", id); ss_stop(api, why); }
    return c;
}
static ctl *ctl_add(const char *api, obj *d, uint32_t id, int type, uint64_t label_g)
{
    ctl *c;
    char why[160];

    if (ctl_find(d, id) != NULL) { snprintf(why, sizeof why, "control id %u is already used: the page names no HRESULT for it (S-dlg1-custom)", id); ss_stop(api, why); }
    if (d->nctls == d->ctl_cap) {
        d->ctl_cap = d->ctl_cap ? d->ctl_cap * 2 : 8;
        d->ctls = realloc(d->ctls, d->ctl_cap * sizeof *d->ctls);
        if (d->ctls == NULL) ss_stop(api, "out of memory");
    }
    c = &d->ctls[d->nctls++];
    memset(c, 0, sizeof *c);
    c->id = id; c->type = type; c->state = CDCS_ENABLEDVISIBLE;
    c->label = wdup_guest(api, label_g);
    return c;
}
static citem *item_find(ctl *c, uint32_t id)
{
    unsigned i;

    for (i = 0; i < c->nitems; i++) if (c->items[i].id == id) return &c->items[i];
    return NULL;
}
static citem *item_get(const char *api, ctl *c, uint32_t id)
{
    citem *it = item_find(c, id);
    char why[120];

    if (it == NULL) { snprintf(why, sizeof why, "item id %u does not exist in control %u: the page names no HRESULT for it (S-dlg1-custom)", id, c->id); ss_stop(api, why); }
    return it;
}
static int is_container(const ctl *c) { return c->type == C_MENU || c->type == C_COMBO || c->type == C_RADIO || c->type == C_OPENDROP; }

void ss_imp_IFileDialogCustomize_EnableOpenDropDown(void)
{
    ctl_add("IFileDialogCustomize::EnableOpenDropDown", cdlg("IFileDialogCustomize::EnableOpenDropDown"), (uint32_t)R[2], C_OPENDROP, 0);
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_AddMenu(void) { ctl_add("IFileDialogCustomize::AddMenu", cdlg("IFileDialogCustomize::AddMenu"), (uint32_t)R[2], C_MENU, R[8]); R[0] = SS_HR_S_OK; }
void ss_imp_IFileDialogCustomize_AddPushButton(void) { ctl_add("IFileDialogCustomize::AddPushButton", cdlg("IFileDialogCustomize::AddPushButton"), (uint32_t)R[2], C_BUTTON, R[8]); R[0] = SS_HR_S_OK; }
void ss_imp_IFileDialogCustomize_AddComboBox(void) { ctl_add("IFileDialogCustomize::AddComboBox", cdlg("IFileDialogCustomize::AddComboBox"), (uint32_t)R[2], C_COMBO, 0); R[0] = SS_HR_S_OK; }
void ss_imp_IFileDialogCustomize_AddRadioButtonList(void) { ctl_add("IFileDialogCustomize::AddRadioButtonList", cdlg("IFileDialogCustomize::AddRadioButtonList"), (uint32_t)R[2], C_RADIO, 0); R[0] = SS_HR_S_OK; }
void ss_imp_IFileDialogCustomize_AddCheckButton(void)
{
    ctl *c = ctl_add("IFileDialogCustomize::AddCheckButton", cdlg("IFileDialogCustomize::AddCheckButton"), (uint32_t)R[2], C_CHECK, R[8]);

    c->checked = (uint32_t)R[9] != 0;
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_AddEditBox(void)
{
    ctl *c = ctl_add("IFileDialogCustomize::AddEditBox", cdlg("IFileDialogCustomize::AddEditBox"), (uint32_t)R[2], C_EDIT, 0);

    c->text = wdup_guest("IFileDialogCustomize::AddEditBox", R[8]);
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_AddSeparator(void) { ctl_add("IFileDialogCustomize::AddSeparator", cdlg("IFileDialogCustomize::AddSeparator"), (uint32_t)R[2], C_SEP, 0); R[0] = SS_HR_S_OK; }
void ss_imp_IFileDialogCustomize_AddText(void)
{
    ctl *c = ctl_add("IFileDialogCustomize::AddText", cdlg("IFileDialogCustomize::AddText"), (uint32_t)R[2], C_TEXT, 0);

    c->text = wdup_guest("IFileDialogCustomize::AddText", R[8]);
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_SetControlLabel(void)
{
    static const char api[] = "IFileDialogCustomize::SetControlLabel";
    ctl *c = ctl_get(api, cdlg(api), (uint32_t)R[2]);

    set_str(&c->label, R[8], api);
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_GetControlState(void)
{
    static const char api[] = "IFileDialogCustomize::GetControlState";
    ctl *c = ctl_get(api, cdlg(api), (uint32_t)R[2]);

    if (R[8] == 0) ss_stop(api, "pdwState is NULL: the page gives no behaviour");
    ss_st(R[8], 4, c->state);
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_SetControlState(void)
{
    static const char api[] = "IFileDialogCustomize::SetControlState";
    ctl *c = ctl_get(api, cdlg(api), (uint32_t)R[2]);

    c->state = (uint32_t)R[8];
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_GetEditBoxText(void)
{
    static const char api[] = "IFileDialogCustomize::GetEditBoxText";
    ctl *c = ctl_get(api, cdlg(api), (uint32_t)R[2]);
    const uint16_t *s;

    if (c->type != C_EDIT) ss_stop(api, "the control is not an edit box");
    if (R[8] == 0) ss_stop(api, "ppszText is NULL: the page gives no behaviour");
    s = c->text != NULL ? c->text : (const uint16_t *)u"";
    ss_st(R[8], 8, task_wstr(s, ss_w_len(s)));
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_SetEditBoxText(void)
{
    static const char api[] = "IFileDialogCustomize::SetEditBoxText";
    ctl *c = ctl_get(api, cdlg(api), (uint32_t)R[2]);

    if (c->type != C_EDIT) ss_stop(api, "the control is not an edit box");
    set_str(&c->text, R[8], api);
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_GetCheckButtonState(void)
{
    static const char api[] = "IFileDialogCustomize::GetCheckButtonState";
    ctl *c = ctl_get(api, cdlg(api), (uint32_t)R[2]);

    if (c->type != C_CHECK) ss_stop(api, "the control is not a check button");
    if (R[8] == 0) ss_stop(api, "pbChecked is NULL: the page gives no behaviour");
    ss_st(R[8], 4, c->checked ? 1u : 0u);
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_SetCheckButtonState(void)
{
    static const char api[] = "IFileDialogCustomize::SetCheckButtonState";
    ctl *c = ctl_get(api, cdlg(api), (uint32_t)R[2]);

    if (c->type != C_CHECK) ss_stop(api, "the control is not a check button");
    c->checked = (uint32_t)R[8] != 0;
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_AddControlItem(void)
{
    static const char api[] = "IFileDialogCustomize::AddControlItem";
    ctl *c = ctl_get(api, cdlg(api), (uint32_t)R[2]);
    uint32_t id = (uint32_t)R[8];
    citem *it;

    if (!is_container(c)) ss_stop(api, "the control is not a container (menu, combo box, option button group, open drop-down): the page names no HRESULT for it");
    if (item_find(c, id) != NULL) ss_stop(api, "the item id is already used in the control: the page names no HRESULT for it (S-dlg1-custom)");
    if (c->nitems == c->cap) {
        c->cap = c->cap ? c->cap * 2 : 8;
        c->items = realloc(c->items, c->cap * sizeof *c->items);
        if (c->items == NULL) ss_stop(api, "out of memory");
    }
    it = &c->items[c->nitems++];
    it->id = id; it->state = CDCS_ENABLEDVISIBLE; it->label = wdup_guest(api, R[9]);
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_RemoveControlItem(void)
{
    static const char api[] = "IFileDialogCustomize::RemoveControlItem";
    ctl *c;
    citem *it;
    unsigned k;

    /* Decision 0188 (S-exp1-removeitem-unknown): the engine's SECOND file dialog of a session (Export twice, or Open then Export) calls RemoveControlItem(1900, 1901) on its new dialog's customize interface BEFORE
     * it adds the menu 1900: the control does not exist there. The page names no HRESULT for an unknown control or item ('S_OK, otherwise an HRESULT error code'), so this is a choice: E_INVALIDARG
     * (0x80070057, 'one or more arguments are invalid': the id names nothing), printed on stderr. A real dialog also lacks the control (it is a new object), and the real engine goes on, so it must be able
     * to take a failure there; whether it ignores it or reacts to the code is what the run shows. */
    c = ctl_find(cdlg(api), (uint32_t)R[2]);
    it = c != NULL ? item_find(c, (uint32_t)R[8]) : NULL;
    if (c == NULL || it == NULL) {
        fprintf(stderr, "filedlg: RemoveControlItem(control %u, item %u): %s does not exist on this dialog: answering E_INVALIDARG (0x80070057), a choice (S-exp1-removeitem-unknown)\n", (unsigned)R[2], (unsigned)R[8], c == NULL ? "the control" : "the item");
        R[0] = SS_HR_E_INVALIDARG;
        return;
    }
    k = (unsigned)(it - c->items);

    free(it->label);
    memmove(&c->items[k], &c->items[k + 1], (c->nitems - k - 1) * sizeof *c->items);
    c->nitems--;
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_RemoveAllControlItems(void)
{
    static const char api[] = "IFileDialogCustomize::RemoveAllControlItems";
    ctl *c = ctl_get(api, cdlg(api), (uint32_t)R[2]);
    unsigned k;

    for (k = 0; k < c->nitems; k++) free(c->items[k].label);
    c->nitems = 0;
    c->has_selected = 0;
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_GetControlItemState(void)
{
    static const char api[] = "IFileDialogCustomize::GetControlItemState";
    ctl *c = ctl_get(api, cdlg(api), (uint32_t)R[2]);
    citem *it = item_get(api, c, (uint32_t)R[8]);

    if (R[9] == 0) ss_stop(api, "pdwState is NULL: the page gives no behaviour");
    ss_st(R[9], 4, it->state);
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_SetControlItemState(void)
{
    static const char api[] = "IFileDialogCustomize::SetControlItemState";
    ctl *c = ctl_get(api, cdlg(api), (uint32_t)R[2]);
    citem *it = item_get(api, c, (uint32_t)R[8]);

    it->state = (uint32_t)R[9];
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_GetSelectedControlItem(void)
{
    static const char api[] = "IFileDialogCustomize::GetSelectedControlItem";
    ctl *c = ctl_get(api, cdlg(api), (uint32_t)R[2]);

    if (c->type == C_MENU) ss_stop(api, "the page: 'This method cannot be called on menus'");
    if (!is_container(c)) ss_stop(api, "the control is not a container: the page names no HRESULT for it");
    if (R[8] == 0) ss_stop(api, "pdwIDItem is NULL: the page gives no behaviour");
    /* S-dlg1-custom-sel: nobody chose (no host input): a combo box / open drop-down answers its first item (the drop-down 'takes the text of the first item', EnableOpenDropDown page); an option button
     * group with no selection stops by name */
    if (c->has_selected) ss_st(R[8], 4, c->selected);
    else if ((c->type == C_COMBO || c->type == C_OPENDROP) && c->nitems > 0) ss_st(R[8], 4, c->items[0].id);
    else ss_stop(api, "no item is selected and the page does not say what is returned (S-dlg1-custom-sel)");
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_SetSelectedControlItem(void)
{
    static const char api[] = "IFileDialogCustomize::SetSelectedControlItem";
    ctl *c = ctl_get(api, cdlg(api), (uint32_t)R[2]);

    (void)item_get(api, c, (uint32_t)R[8]);
    c->selected = (uint32_t)R[8];
    c->has_selected = 1;
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_StartVisualGroup(void)
{
    obj *d = cdlg("IFileDialogCustomize::StartVisualGroup");

    ctl_add("IFileDialogCustomize::StartVisualGroup", d, (uint32_t)R[2], C_GROUP, R[8]);
    d->group_depth++;
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_EndVisualGroup(void)
{
    obj *d = cdlg("IFileDialogCustomize::EndVisualGroup");

    if (d->group_depth == 0) ss_stop("IFileDialogCustomize::EndVisualGroup", "no visual group is open: the page names no HRESULT for it (S-dlg1-custom)");
    d->group_depth--;
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_MakeProminent(void)
{
    static const char api[] = "IFileDialogCustomize::MakeProminent";
    ctl *c = ctl_get(api, cdlg(api), (uint32_t)R[2]);

    c->prominent = 1;
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileDialogCustomize_SetControlItemText(void)
{
    static const char api[] = "IFileDialogCustomize::SetControlItemText";
    ctl *c = ctl_get(api, cdlg(api), (uint32_t)R[2]);
    citem *it = item_get(api, c, (uint32_t)R[8]);

    set_str(&it->label, R[9], api);
    R[0] = SS_HR_S_OK;
}

/* ---- the host picker ---- */
static ss_filedlg_picker picker;
void ss_filedlg_set_picker(ss_filedlg_picker p) { picker = p; }

/* Native harness picker: SS_FILEDLG_PICK = guest path(s) separated by '|', or SS_FILEDLG_PICK_FILE = a host text file with one guest path per line (a path with spaces does not survive the harness script's `setenv`).
 * It stands for the USER'S input; the line printed says so. */
static int env_picker(const ss_filedlg_request *rq, uint16_t ***paths, unsigned *n)
{
    const char *e = SS_TEST_GETENV(rq->save ? "SS_FILEDLG_SAVE" : "SS_FILEDLG_PICK"), *pf = SS_TEST_GETENV(rq->save ? "SS_FILEDLG_SAVE_FILE" : "SS_FILEDLG_PICK_FILE");   /* a Save dialog reads its own variables (decision 0188) */
    char *copy = NULL, *tok, *save = NULL;
    unsigned k = 0;
    uint16_t **v;

    if (pf != NULL && *pf != '\0') {
        FILE *f = fopen(pf, "rb");
        size_t cap = 65536, len;

        if (f == NULL) ss_stop("filedlg", "SS_FILEDLG_PICK_FILE cannot be opened");
        copy = malloc(cap);
        if (copy == NULL) ss_stop("filedlg", "out of memory");
        len = fread(copy, 1, cap - 1, f);
        fclose(f);
        if (len == 0) ss_stop("filedlg", "SS_FILEDLG_PICK_FILE is empty or not a readable file (the harness script's setenv keeps only 63 characters of a value: use a short path)");
        copy[len] = '\0';
        for (tok = copy; *tok; tok++) if (*tok == '\n' || *tok == '\r') *tok = '|';
        e = copy;
    } else if (e != NULL && *e != '\0') {
        copy = strdup(e);
    } else {
        return 0;
    }
    {
        char *work = strdup(e);

        v = calloc(64, sizeof *v);
        if (work == NULL || v == NULL) ss_stop("filedlg", "out of memory");
        for (tok = strtok_r(work, "|", &save); tok != NULL && k < 64; tok = strtok_r(NULL, "|", &save)) v[k++] = wdup_utf8(tok);
        fprintf(stderr, "filedlg: THE SELECTION WAS GIVEN BY THE HARNESS (%s), standing for the user's input; it is not the engine's output: %s\n", pf != NULL && *pf != '\0' ? (rq->save ? "SS_FILEDLG_SAVE_FILE" : "SS_FILEDLG_PICK_FILE") : (rq->save ? "SS_FILEDLG_SAVE" : "SS_FILEDLG_PICK"), e);
        free(work);
    }
    free(copy);
    *paths = v;
    *n = k;
    return k > 0;
}

/* ---- the browser picker (decision 0193, fpick1, PROVISIONAL; always compiled since decision 0243) ----
 * The user is the person at the page. Show() hands the request to the page through ss_filedlg_host_pick (SYNCHRONOUS: it records the request and returns NULL at once). Then Show() waits cooperatively: while the answer is
 * NULL it gives the processor to the other guest threads (ss_thread_sleep, so the mixer keeps running) and polls the page through ss_filedlg_host_poll (an ASYNC import, JSPI: harness/web/filedlg/ss_filedlg_lib.js,
 * which also lets the host run its tasks). The answer is `OK`, then one line per item: role, host ID, size, FILETIME, and UTF-8 guest path, separated by tabs. R and E register metadata for files already in OPFS;
 * S registers a Save target and D names a directory. The native harness picks from its environment first. */
#ifdef __EMSCRIPTEN__
extern const char *ss_filedlg_host_pick(const char *request_json);   /* the page's JS library (ss_filedlg_lib.js) */
extern const char *ss_filedlg_host_poll(void);
#define SS_HAS_HOST_PICK 1
#define SS_HAS_HOST_POLL 1
#else
int ss_vfs_make_dirs(const uint16_t *wdir) __attribute__((weak));
int ss_vfs_put_host_file(const uint16_t *wpath, unsigned file, uint64_t size, uint32_t attrs, uint64_t filetime) __attribute__((weak));
int ss_vfs_file_state(const uint16_t *wpath, uint64_t *size, unsigned *opens, uint64_t *wt, const uint8_t **data) __attribute__((weak));
extern const char *ss_filedlg_host_pick(const char *request_json) __attribute__((weak));   /* a native link list may supply a stub (the tests); without it the harness environment answers */
extern const char *ss_filedlg_host_poll(void) __attribute__((weak));
#define SS_HAS_HOST_PICK (ss_filedlg_host_pick != NULL)
#define SS_HAS_HOST_POLL (ss_filedlg_host_poll != NULL)
#endif

static void json_str(FILE *f, const uint16_t *w)
{
    fputc('"', f);
    for (; *w; w++) {
        if (*w == '"' || *w == '\\') { fputc('\\', f); fputc((char)*w, f); }
        else if (*w < 0x20 || *w >= 0x7f) fprintf(f, "\\u%04x", *w);
        else fputc((char)*w, f);
    }
    fputc('"', f);
}
static void json_opt(FILE *f, const uint16_t *w)
{
    if (w == NULL) fputs("null", f); else json_str(f, w);
}

static char *utf16_to_utf8(const uint16_t *w, size_t *outlen)
{
    size_t n = ss_w_len(w), i, k = 0;
    char *d = malloc(n * 3 + 1);

    if (d == NULL) ss_stop("filedlg", "out of memory");
    for (i = 0; i < n; i++) {
        uint32_t cp = w[i];

        if (cp >= 0xd800 && cp < 0xdc00 && i + 1 < n && w[i + 1] >= 0xdc00 && w[i + 1] < 0xe000) { cp = 0x10000 + ((cp - 0xd800) << 10) + (w[i + 1] - 0xdc00); i++; }
        if (cp < 0x80) d[k++] = (char)cp;
        else if (cp < 0x800) { d[k++] = (char)(0xc0 | (cp >> 6)); d[k++] = (char)(0x80 | (cp & 0x3f)); }
        else if (cp < 0x10000) { d[k++] = (char)(0xe0 | (cp >> 12)); d[k++] = (char)(0x80 | ((cp >> 6) & 0x3f)); d[k++] = (char)(0x80 | (cp & 0x3f)); }
        else { d[k++] = (char)(0xf0 | (cp >> 18)); d[k++] = (char)(0x80 | ((cp >> 12) & 0x3f)); d[k++] = (char)(0x80 | ((cp >> 6) & 0x3f)); d[k++] = (char)(0x80 | (cp & 0x3f)); }
    }
    d[k] = 0;
    if (outlen != NULL) *outlen = k;
    return d;
}

/* The files the page's answers name are watched: a Save target (role S), and the project the person opened (role R, a .flp), whose later write is a save as well. A .flp that the engine opens for writing
 * without a dialog is watched the same way (Issue #2367, ss_filedlg_saved_write_open). ss_filedlg_saved_poll tells the page when the engine has finished writing one (no open handle, the size and the
 * last-write time unchanged between two polls). */
#define MAX_SAVED 16u
static struct { uint16_t *path; uint64_t size, wt, rep_size, rep_wt; int seen, reported; } saved[MAX_SAVED];
static unsigned nsaved;
static char saved_line[1024];
static void saved_track(const uint16_t *w)
{
    unsigned i;
    uint16_t *c = wdup(w, ss_w_len(w));
    uint64_t size = 0, wt = 0;
    unsigned opens = 0;
    int exists = ss_vfs_file_state(w, &size, &opens, &wt, NULL) >= 2;

    for (i = 0; i < nsaved; i++)
        if (ss_w_icmp(saved[i].path, ss_w_len(saved[i].path), c, ss_w_len(c)) == 0) break;
    if (i == nsaved) {
        if (nsaved == MAX_SAVED) { free(saved[0].path); memmove(&saved[0], &saved[1], (MAX_SAVED - 1u) * sizeof saved[0]); i--; }
        else nsaved++;
    } else free(saved[i].path);
    memset(&saved[i], 0, sizeof saved[0]);
    saved[i].path = c;
    saved[i].reported = exists;
    saved[i].rep_size = size;
    saved[i].rep_wt = wt;
}
static int is_project_path(const uint16_t *w)
{
    size_t n = ss_w_len(w);

    return n >= 4 && ss_w_icmp(w + n - 4, 4, (const uint16_t *)u".flp", 4) == 0;
}

void ss_filedlg_saved_write_open(const uint16_t *w)
{
    if (is_project_path(w)) saved_track(w);
}

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#define FPICK_EXPORT EMSCRIPTEN_KEEPALIVE
#else
#define FPICK_EXPORT
#endif
/* For the Worker at idle: NULL, or `<size> TAB <guest path>` for a completed OPFS save. */
FPICK_EXPORT const char *ss_filedlg_saved_poll(void)
{
    unsigned i;

    for (i = 0; i < nsaved; i++) {
        uint64_t size = 0, wt = 0;
        unsigned opens = 0;
        int same;

        if (ss_vfs_file_state(saved[i].path, &size, &opens, &wt, NULL) != 2 || opens != 0) { saved[i].seen = 0; continue; }
        same = saved[i].seen && saved[i].size == size && saved[i].wt == wt;
        saved[i].size = size; saved[i].wt = wt; saved[i].seen = 1;
        if (!same || (saved[i].reported && saved[i].rep_size == size && saved[i].rep_wt == wt)) continue;
        saved[i].reported = 1; saved[i].rep_size = size; saved[i].rep_wt = wt;
        {
            char *u = utf16_to_utf8(saved[i].path, NULL);

            snprintf(saved_line, sizeof saved_line, "%llu\t%s", (unsigned long long)size, u);
            free(u);
        }
        return saved_line;
    }
    return NULL;
}

/* decision 0216 (opfs1, PROVISIONAL): the answer may also carry `TYPE TAB <n>` (the file type the person picked in the page's window, 1-based; GetFileTypeIndex returns it after Show) and, for a folder dialog
 * (FOS_PICKFOLDERS), a line `D TAB 0 TAB 0 TAB <guest folder>` (the folder, created on the volume here; E lines may put its files). An older page never sends either, an older bundle's JS library never forwards them. */
static uint32_t browser_type_index;
/* The page numbers its registered OPFS files from 1 (0 = none, app/src/engine/wasm-runtime.ts); the volume numbers its host files from 0. */
static int put_page_file(const uint16_t *w, unsigned long long id, uint64_t size, uint64_t wt)
{
    if (id == 0 || id > UINT32_MAX) return 8;
    return ss_vfs_put_host_file(w, (unsigned)(id - 1), size, 0x20, wt);
}
/* A path from the page is acceptable when the volume takes it; the page has sanitised it already (app/src/engine/filedlg.ts), this is the second check: drive-absolute, components valid. */
static int browser_picker(const ss_filedlg_request *rq, uint16_t ***paths, unsigned *n)
{
    char *buf = NULL, *ans, *copy, *line, *save = NULL;
    size_t len = 0;
    FILE *f;
    unsigned i, k = 0, cap = 16;
    uint16_t **v;
    int cancelled = 0;

    browser_type_index = 0;
    if (env_picker(rq, paths, n)) return 1;   /* the native harness's selection wins (and says so); with neither variable set the person is asked */
    f = open_memstream(&buf, &len);
    if (f == NULL) ss_stop("filedlg", "open_memstream failed");
    fprintf(f, "{\"save\":%d,\"options\":%u,\"filterIndex\":%u,\"title\":", rq->save ? 1 : 0, rq->options, rq->filter_index);
    json_opt(f, rq->title);
    fputs(",\"okLabel\":", f); json_opt(f, rq->ok_label);
    fputs(",\"fileName\":", f); json_opt(f, rq->file_name);
    fputs(",\"defaultExt\":", f); json_opt(f, rq->default_ext);
    fputs(",\"folder\":", f); json_opt(f, rq->folder);
    fputs(",\"filters\":[", f);
    for (i = 0; i < rq->nfilters; i++) {
        fprintf(f, "%s[", i ? "," : "");
        json_opt(f, rq->filter_name[i]);
        fputc(',', f);
        json_opt(f, rq->filter_spec[i]);
        fputc(']', f);
    }
    fputs("]}", f);
    fclose(f);
    ans = (char *)ss_filedlg_host_pick(buf);   /* at once: the request is with the page (NULL = not answered yet) */
    free(buf);
    while (ans == NULL && SS_HAS_HOST_POLL) {
        if (ss_thread_sleep == NULL) ss_stop("filedlg", "the browser picker waits for the person through the guest scheduler, and ss_thread.c is not linked (decision 0122)");
        ss_thread_sleep("filedlg", 1);   /* the other guest threads run meanwhile (the mixer) */
        ans = (char *)ss_filedlg_host_poll();   /* yields one host task while the person has not answered */
    }
    if (ans == NULL) return 0;
    copy = ans;
    v = malloc(cap * sizeof *v);
    if (v == NULL) ss_stop("filedlg", "out of memory");
    for (line = strtok_r(copy, "\n", &save); line != NULL; line = strtok_r(NULL, "\n", &save)) {
        char role, *p1, *p2, *p3, *p4, *end;
        unsigned long long id, size, wt;
        uint16_t *w;
        int rc;

        if (strncmp(line, "CANCEL", 6) == 0) { cancelled = 1; break; }
        if (strcmp(line, "OK") == 0) continue;
        if (strncmp(line, "TYPE\t", 5) == 0) { unsigned long t = strtoul(line + 5, &end, 10); if (t >= 1 && t <= rq->nfilters) browser_type_index = (uint32_t)t; continue; }
        role = line[0];
        p1 = strchr(line, '\t');
        p2 = p1 != NULL ? strchr(p1 + 1, '\t') : NULL;
        p3 = p2 != NULL ? strchr(p2 + 1, '\t') : NULL;
        p4 = p3 != NULL ? strchr(p3 + 1, '\t') : NULL;
        if ((role != 'R' && role != 'E' && role != 'S' && role != 'D') || p4 == NULL) { fprintf(stderr, "filedlg: the page's answer has a line this model does not know: cancelled\n"); cancelled = 1; break; }
        id = strtoull(p1 + 1, &end, 10);
        size = strtoull(p2 + 1, &end, 10);
        wt = strtoull(p3 + 1, &end, 10);
        w = wdup_utf8(p4 + 1);
        if (role == 'D') {
            rc = (rq->options & FOS_PICKFOLDERS) ? ss_vfs_make_dirs(w) : -1;   /* the folder the person chose in the page: it exists on the volume from now on (its files, if any, come as E lines) */
            if (rc != 0) { fprintf(stderr, "filedlg: the folder the page chose is not one the volume takes (%d) or the dialog is not a folder dialog: cancelled\n", rc); free(w); cancelled = 1; break; }
        } else if (role == 'S') {
            size_t pn = (size_t)(base_name(w) - w);
            uint16_t *par = wdup(w, pn > 3 ? pn - 1 : pn);

            rc = ss_vfs_make_dirs(par);
            free(par);
            if (rc != 0 || ss_w_len(w) < 4 || base_name(w)[0] == 0) { fprintf(stderr, "filedlg: the Save target is not a path the volume takes (%d): cancelled\n", rc); free(w); cancelled = 1; break; }
            /* An existing target is mounted, not created or truncated by the dialog. */
            if (id && put_page_file(w, id, size, wt) != 0) {
                fprintf(stderr, "filedlg: the volume did not register the existing Save target: cancelled\n");
                free(w); cancelled = 1; break;
            }
            saved_track(w);
        } else if (role == 'R' && (rq->options & FOS_PICKFOLDERS)) {
            fprintf(stderr, "filedlg: the page answered a folder dialog with a file: cancelled\n"); free(w); cancelled = 1; break;
        } else {
            rc = put_page_file(w, id, size, wt);
            if (rc != 0) { fprintf(stderr, "filedlg: the volume did not register the chosen OPFS file (%d): cancelled\n", rc); free(w); cancelled = 1; break; }
            if (role == 'R' && is_project_path(w)) saved_track(w);
        }
        if (role == 'E') { free(w); continue; }
        if (k == cap) {
            uint16_t **grown = realloc(v, 2u * cap * sizeof *v);
            if (!grown) ss_stop("filedlg", "out of memory");
            v = grown;
            cap *= 2u;
        }
        v[k++] = w;
    }
    free(ans);
    if (cancelled || k == 0) {
        for (i = 0; i < k; i++) free(v[i]);
        free(v);
        return 0;
    }
    fprintf(stderr, "filedlg: THE %s WAS MADE BY THE PERSON AT THE PAGE (%u item%s); files stay in local browser storage\n", rq->save ? "SAVE TARGET" : "SELECTION", k, k == 1 ? "" : "s");
    *paths = v;
    *n = k;
    return 1;
}

/* File > Manage files (Issue #1521, ss_hle.c): the page shows its file window (the plain file manager, with no choice to make) and the guest
 * waits for the person to close it, as it waits for a dialog; the answer is not used. Without a host picker nothing is shown. */
int ss_filedlg_manage_open(void)
{
    static const char req[] = "{\"manage\":true,\"save\":false,\"options\":0,\"filterIndex\":0,\"title\":null,\"okLabel\":null,\"fileName\":null,\"defaultExt\":null,\"folder\":null,\"filters\":[]}";
    char *ans;

    if (!SS_HAS_HOST_PICK) return 0;
    ans = (char *)ss_filedlg_host_pick(req);
    while (ans == NULL && SS_HAS_HOST_POLL) {
        if (ss_thread_sleep == NULL) ss_stop("filedlg", "the file window waits for the person through the guest scheduler, and ss_thread.c is not linked (decision 0122)");
        ss_thread_sleep("filedlg", 1);
        ans = (char *)ss_filedlg_host_poll();
    }
    free(ans);
    return 1;
}

/* ---- the dialog ---- */
void ss_imp_IFileOpenDialog_SetFileTypes(void)
{
    static const char api[] = "IFileDialog::SetFileTypes";
    obj *d = self(api, K_DIALOG);
    uint32_t n = (uint32_t)R[2];
    uint64_t spec = R[8];
    unsigned i;

    if (d->types_set) { R[0] = SS_HR_E_UNEXPECTED; return; }
    if (d->options & FOS_PICKFOLDERS) { R[0] = SS_HR_E_UNEXPECTED; return; }
    if (spec == 0) { R[0] = SS_HR_E_INVALIDARG; return; }
    if (n > SS_FILEDLG_MAX_FILTERS) ss_stop(api, "more file types than this model keeps (a limit of the model)");
    for (i = 0; i < n; i++) {
        d->fname[i] = wdup_guest(api, ss_ld(spec + 16u * i, 8));
        d->fspec[i] = wdup_guest(api, ss_ld(spec + 16u * i + 8, 8));
    }
    d->nfilters = n;
    d->types_set = 1;
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileOpenDialog_SetFileTypeIndex(void)
{
    obj *d = self("IFileDialog::SetFileTypeIndex", K_DIALOG);

    d->type_index = (uint32_t)R[2];
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileOpenDialog_GetFileTypeIndex(void)
{
    static const char api[] = "IFileDialog::GetFileTypeIndex";
    obj *d = self(api, K_DIALOG);

    if (R[2] == 0) ss_stop(api, "piFileType is NULL: the page gives no behaviour");
    ss_st(R[2], 4, d->type_index != 0 ? d->type_index : 1u);   /* S-dlg1-fti: one-based; the first type is selected when none was set */
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileOpenDialog_Advise(void)
{
    static const char api[] = "IFileDialog::Advise";
    obj *d = self(api, K_DIALOG);
    uint64_t sink = R[2], pck = R[8];
    unsigned i;

    if (sink == 0 || pck == 0) ss_stop(api, "NULL pfde or pdwCookie: the page gives no behaviour");
    for (i = 0; i < MAX_SINKS && d->sink[i] != 0; i++) {}
    if (i == MAX_SINKS) ss_stop(api, "more event handlers than this model keeps (a limit of the model)");
    com_addref_guest(sink);   /* S-dlg1-advise-ref: the dialog keeps its own reference to the handler, as COM practice for a stored interface pointer */
    d->sink[i] = sink;
    d->cookie[i] = ++d->next_cookie;
    ss_st(pck, 4, d->cookie[i]);
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileOpenDialog_Unadvise(void)
{
    static const char api[] = "IFileDialog::Unadvise";
    obj *d = self(api, K_DIALOG);
    uint32_t ck = (uint32_t)R[2];
    unsigned i;

    for (i = 0; i < MAX_SINKS; i++)
        if (d->sink[i] != 0 && d->cookie[i] == ck) {
            uint64_t s = d->sink[i];
            d->sink[i] = 0;
            com_release_guest(s);
            R[0] = SS_HR_S_OK;
            return;
        }
    ss_stop(api, "a cookie that Advise did not hand out: the page gives no behaviour");
}
void ss_imp_IFileOpenDialog_SetOptions(void)
{
    obj *d = self("IFileDialog::SetOptions", K_DIALOG);

    d->options = (uint32_t)R[2];
    d->opt_set = 1;
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileOpenDialog_GetOptions(void)
{
    static const char api[] = "IFileDialog::GetOptions";
    obj *d = self(api, K_DIALOG);

    if (R[2] == 0) ss_stop(api, "pfos is NULL: the page gives no behaviour");
    /* S-dlg1-opt-default: a new Open dialog starts with FOS_PATHMUSTEXIST | FOS_FILEMUSTEXIST (the two flags the FILEOPENDIALOGOPTIONS page calls defaults); a real dialog may start with more */
    ss_st(R[2], 4, d->opt_set ? d->options : d->save ? (FOS_OVERWRITEPROMPT | FOS_NOREADONLYRETURN | FOS_PATHMUSTEXIST) : (FOS_PATHMUSTEXIST | FOS_FILEMUSTEXIST));   /* S-exp1-opt-default: Save = the three flags the FILEOPENDIALOGOPTIONS page calls defaults for the Save dialog (and for both) */
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileOpenDialog_SetDefaultFolder(void)
{
    static const char api[] = "IFileDialog::SetDefaultFolder";
    obj *d = self(api, K_DIALOG);
    obj *it = foreign(api, R[2], K_ITEM);

    it->refs++;
    obj_release_internal(d->default_folder);
    d->default_folder = it;
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileOpenDialog_SetFolder(void)
{
    static const char api[] = "IFileDialog::SetFolder";
    obj *d = self(api, K_DIALOG);
    obj *it = foreign(api, R[2], K_ITEM);

    it->refs++;
    obj_release_internal(d->folder);
    d->folder = it;
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileOpenDialog_GetFolder(void)
{
    static const char api[] = "IFileDialog::GetFolder";
    obj *d = self(api, K_DIALOG);

    if (R[2] == 0) ss_stop(api, "ppsi is NULL: the page gives no behaviour");
    if (d->folder == NULL) ss_stop(api, "no folder was set and the page does not say which one a dialog would show (the user's last folder)");
    d->folder->refs++;
    ss_st(R[2], 8, (uint64_t)(uintptr_t)d->folder);
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileOpenDialog_GetCurrentSelection(void)
{
    ss_stop("IFileDialog::GetCurrentSelection", "not modelled: the model has no selection while a dialog is open (Show returns at once)");
}
static void set_str(uint16_t **slot, uint64_t g, const char *api)
{
    uint16_t *n = wdup_guest(api, g);

    free(*slot);
    *slot = n;
}
void ss_imp_IFileOpenDialog_SetFileName(void)
{
    obj *d = self("IFileDialog::SetFileName", K_DIALOG);

    set_str(&d->file_name, R[2], "IFileDialog::SetFileName");
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileOpenDialog_GetFileName(void)
{
    static const char api[] = "IFileDialog::GetFileName";
    obj *d = self(api, K_DIALOG);
    const uint16_t *nm;

    if (R[2] == 0) ss_stop(api, "pszName is NULL: the page gives no behaviour");
    /* S-dlg1-getfilename: after a successful Show the name of the (first) chosen item, else the name set by SetFileName, else an empty string */
    if (d->result_ok && d->nresults > 0) nm = base_name(d->results[0]->path); else nm = d->file_name != NULL ? d->file_name : (const uint16_t *)u"";
    ss_st(R[2], 8, task_wstr(nm, ss_w_len(nm)));
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileOpenDialog_SetTitle(void)
{
    obj *d = self("IFileDialog::SetTitle", K_DIALOG);

    set_str(&d->title, R[2], "IFileDialog::SetTitle");
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileOpenDialog_SetOkButtonLabel(void)
{
    obj *d = self("IFileDialog::SetOkButtonLabel", K_DIALOG);

    set_str(&d->ok_label, R[2], "IFileDialog::SetOkButtonLabel");
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileOpenDialog_SetFileNameLabel(void)
{
    obj *d = self("IFileDialog::SetFileNameLabel", K_DIALOG);

    set_str(&d->name_label, R[2], "IFileDialog::SetFileNameLabel");
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileOpenDialog_SetDefaultExtension(void)
{
    obj *d = self("IFileDialog::SetDefaultExtension", K_DIALOG);

    set_str(&d->default_ext, R[2], "IFileDialog::SetDefaultExtension");
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileOpenDialog_AddPlace(void)
{
    static const char api[] = "IFileDialog::AddPlace";
    obj *d = self(api, K_DIALOG);

    (void)foreign(api, R[2], K_ITEM);
    d->nplaces++;
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileOpenDialog_Close(void)
{
    ss_stop("IFileDialog::Close", "not modelled: Show never returns to the guest while a dialog is open, so there is no moment at which the guest could close it");
}
void ss_imp_IFileOpenDialog_SetClientGuid(void)
{
    static const char api[] = "IFileDialog::SetClientGuid";
    obj *d = self(api, K_DIALOG);

    if (R[2] == 0) ss_stop(api, "guid is NULL: the page gives no behaviour");
    guid_read(R[2], &d->client_guid);
    d->has_client_guid = 1;
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileOpenDialog_ClearClientData(void)
{
    (void)self("IFileDialog::ClearClientData", K_DIALOG);
    R[0] = SS_HR_S_OK;   /* the model persists nothing between dialogs */
}
void ss_imp_IFileOpenDialog_SetFilter(void)
{
    ss_stop("IFileDialog::SetFilter", "the page: 'SetFilter is no longer available for use as of Windows 7' and gives no return value");
}

/* Calls IFileDialogEvents::OnFileOk(pfd) of every handler; returns 0 when one of them refuses with S_FALSE. */
static int events_on_file_ok(obj *d)
{
    unsigned i;

    for (i = 0; i < MAX_SINKS; i++) {
        uint64_t s = d->sink[i], vt, fn;
        uint32_t hr;

        if (s == 0) continue;
        vt = ss_ld(s, 8);
        fn = ss_ld(vt + 8u * 3u, 8);   /* OnFileOk = slot 3 */
        d->refs++;                       /* the pfd parameter is a borrowed pointer; keep the dialog alive across the call */
        hr = (uint32_t)ss_call_guest(fn, s, (uint64_t)(uintptr_t)d, 0, 0);
        d->refs--;
        if (hr == SS_HR_S_FALSE) return 0;
        /* S-dlg1-onfileok-notimpl (a GUESS of the shell's behaviour, not from a page): E_NOTIMPL (0x80004001, Common HRESULT Values) from a handler that does not implement the event is 'not handled' and the
         * dialog goes on, as with S_OK. The engine's handler answers it (decision 0178, trace). */
        if (hr == 0x80004001u) continue;
        if (hr != SS_HR_S_OK) ss_stop("IFileDialogEvents::OnFileOk", "the handler returned neither S_OK, S_FALSE nor E_NOTIMPL: the page names no other value");
    }
    return 1;
}

/* A Save dialog's chosen path (decision 0188): the picker's text with the default extension added when the name has none (the SetDefaultExtension page: the extension is appended to a name the user typed
 * without one; whether a leading '.' is allowed is not on the page: both forms are accepted, S-exp1-defext), the folder must exist (FOS_PATHMUSTEXIST, a default of the Save dialog: a real dialog keeps
 * itself open, no user is there to choose again, so the model stops by name), and a name that is an existing directory is refused the same way. An existing FILE with FOS_OVERWRITEPROMPT: the real dialog asks
 * the user; the harness's choice of an existing path stands for 'the user chose it and confirmed the overwrite' and says so (S-exp1-overwrite; the page names IFileDialogEvents::OnOverwrite for the
 * application's own answer: the model does not call it, because the engine's handler is not known to implement it). Returns the (possibly reallocated) path. */
static uint16_t *save_target(const char *api, uint16_t *w, uint32_t attrs_of_w, const ss_filedlg_request *rq)
{
    size_t n = ss_w_len(w);
    const uint16_t *b = base_name(w), *q;
    int has_dot = 0;

    if (w[0] == 0 || n < 3 || !((w[0] >= 'A' && w[0] <= 'Z') || (w[0] >= 'a' && w[0] <= 'z')) || w[1] != ':' || w[2] != '\\') ss_stop(api, "the Save target the harness gave is not a drive-absolute guest path (C:\\...)");
    for (q = b; *q; q++) if (*q == '.') has_dot = 1;
    if (!has_dot && rq->default_ext != NULL && rq->default_ext[0] != 0) {
        const uint16_t *e = rq->default_ext;
        size_t en;
        uint16_t *nw;

        if (e[0] == '.') e++;
        en = ss_w_len(e);
        nw = malloc((n + 1 + en + 1) * sizeof *nw);
        if (nw == NULL) ss_stop(api, "out of memory");
        memcpy(nw, w, n * sizeof *nw);
        nw[n] = '.';
        memcpy(nw + n + 1, e, en * sizeof *nw);
        nw[n + 1 + en] = 0;
        free(w);
        w = nw;
        n = n + 1 + en;
        attrs_of_w = vfs_attrs(w);
    }
    {
        uint16_t *par;
        uint32_t pa;

        par = wdup(w, folder_len(w));
        pa = vfs_attrs(par);
        if (rq->options & FOS_PATHMUSTEXIST) {
            if (pa == 0xFFFFFFFFu || !(pa & ATTR_DIRECTORY)) {
                free(par);
                ss_stop(api, "FOS_PATHMUSTEXIST: the folder of the Save target the harness gave does not exist on the virtual volume (a real dialog keeps itself open)");
            }
        }
        free(par);
    }
    if (attrs_of_w != 0xFFFFFFFFu && (attrs_of_w & ATTR_DIRECTORY)) ss_stop(api, "the Save target the harness gave is an existing directory (a real dialog would open it)");
    if (attrs_of_w != 0xFFFFFFFFu) fprintf(stderr, "filedlg: the Save target exists on the virtual volume; with FOS_OVERWRITEPROMPT a real dialog asks the user: the harness's choice stands for 'the user confirmed the overwrite' (S-exp1-overwrite)\n");
    return w;
}

/* The request's answer from the picker: the host's picker, else the page's (browser_picker), else the harness's variables (env_picker). Shared by IModalWindow::Show and the comdlg32 walls (Issue #2435). */
static int pick_path(const ss_filedlg_request *rq, uint16_t ***paths, unsigned *n)
{
    return picker != NULL ? picker(rq, paths, n) : SS_HAS_HOST_PICK ? browser_picker(rq, paths, n) : env_picker(rq, paths, n);
}

/* One chosen path checked against the request: a Save target (save_target), a folder for FOS_PICKFOLDERS, a file for FOS_FILEMUSTEXIST. The checks that a real dialog would keep itself open for stop by name. */
static uint16_t *accept_pick(const char *api, uint16_t *w, const ss_filedlg_request *rq)
{
    uint32_t a = vfs_attrs(w);
    char pa[400], pb[200];

    if (rq->save) return save_target(api, w, a, rq);
    if (rq->options & FOS_PICKFOLDERS) {
        if (a == 0xFFFFFFFFu || !(a & ATTR_DIRECTORY)) ss_stop(api, "FOS_PICKFOLDERS: the selection the harness gave is not a directory of the virtual volume");
    } else if (rq->options & FOS_FILEMUSTEXIST) {
        if (a == 0xFFFFFFFFu || (a & ATTR_DIRECTORY)) {
            snprintf(pa, sizeof pa, "FOS_FILEMUSTEXIST: the selection the harness gave is not a file of the virtual volume (a real dialog keeps itself open): %s", w2a(w, pb, sizeof pb));
            ss_stop(api, pa);
        }
    }
    return w;
}

void ss_imp_IFileOpenDialog_Show(void)
{
    static const char api[] = "IModalWindow::Show";
    obj *d = self(api, K_DIALOG);
    ss_filedlg_request rq;
    uint16_t **paths = NULL;
    unsigned n = 0, i;
    int picked;

    memset(&rq, 0, sizeof rq);
    rq.save = d->save;
    rq.options = d->opt_set ? d->options : d->save ? (FOS_OVERWRITEPROMPT | FOS_NOREADONLYRETURN | FOS_PATHMUSTEXIST) : (FOS_PATHMUSTEXIST | FOS_FILEMUSTEXIST);
    rq.nfilters = d->nfilters;
    for (i = 0; i < d->nfilters; i++) { rq.filter_name[i] = d->fname[i]; rq.filter_spec[i] = d->fspec[i]; }
    rq.filter_index = d->type_index != 0 ? d->type_index : 1u;
    rq.title = d->title; rq.ok_label = d->ok_label; rq.file_name = d->file_name; rq.default_ext = d->default_ext;
    rq.folder = d->folder != NULL ? d->folder->path : d->default_folder != NULL ? d->default_folder->path : NULL;
    free_results(d);
    d->shown = 1;
    d->result_ok = 0;
    picked = pick_path(&rq, &paths, &n);
    if (picked && n != 0 && picker == NULL && browser_type_index != 0) { d->type_index = browser_type_index; }
    if (!picked || n == 0) {
        R[0] = HR_CANCELLED;
        return;
    }
    if (d->save && n != 1) ss_stop(api, "the picker returned other than one path for a Save dialog");
    if (n > 1 && !(rq.options & FOS_ALLOWMULTISELECT)) ss_stop(api, "the picker returned several items for a dialog without FOS_ALLOWMULTISELECT");
    d->results = calloc(n, sizeof *d->results);
    if (d->results == NULL) ss_stop(api, "out of memory");
    for (i = 0; i < n; i++) {
        paths[i] = accept_pick(api, paths[i], &rq);
        d->results[d->nresults++] = item_new(api, paths[i], ss_w_len(paths[i]));
        free(paths[i]);
    }
    free(paths);
    d->result_ok = 1;
    if (!events_on_file_ok(d)) {
        /* S_FALSE: 'the dialog should remain open'. No user is there to choose again: the model ends it as a cancel (S-dlg1-onfileok-refuse). */
        free_results(d);
        d->result_ok = 0;
        R[0] = HR_CANCELLED;
        return;
    }
    R[0] = SS_HR_S_OK;
}

void ss_imp_IFileOpenDialog_GetResult(void)
{
    static const char api[] = "IFileDialog::GetResult";
    obj *d = self(api, K_DIALOG);

    if (R[2] == 0) ss_stop(api, "ppsi is NULL: the page gives no behaviour");
    ss_st(R[2], 8, 0);
    if (!d->result_ok) { R[0] = SS_HR_E_UNEXPECTED; return; }   /* 'Calling this method at any other time will fail' (S-dlg1-fail-code: E_UNEXPECTED) */
    if (d->nresults != 1) { R[0] = HR_E_FAIL; return; }          /* 'If multiple items were chosen, this method will fail' (S-dlg1-fail-code: E_FAIL) */
    d->results[0]->refs++;
    ss_st(R[2], 8, (uint64_t)(uintptr_t)d->results[0]);
    R[0] = SS_HR_S_OK;
}
static obj *array_of(const char *api, obj *d)
{
    obj *a = obj_new(api, K_ARRAY);
    unsigned i;

    a->items = calloc(d->nresults ? d->nresults : 1, sizeof *a->items);
    if (a->items == NULL) ss_stop(api, "out of memory");
    for (i = 0; i < d->nresults; i++) { a->items[i] = d->results[i]; d->results[i]->refs++; }
    a->nitems = d->nresults;
    return a;
}
void ss_imp_IFileOpenDialog_GetResults(void)
{
    static const char api[] = "IFileOpenDialog::GetResults";
    obj *d = self(api, K_DIALOG);

    if (R[2] == 0) ss_stop(api, "ppenum is NULL: the page gives no behaviour");
    ss_st(R[2], 8, 0);
    if (!d->result_ok) { R[0] = SS_HR_E_UNEXPECTED; return; }
    ss_st(R[2], 8, (uint64_t)(uintptr_t)array_of(api, d));
    R[0] = SS_HR_S_OK;
}
void ss_imp_IFileOpenDialog_GetSelectedItems(void)
{
    ss_stop("IFileOpenDialog::GetSelectedItems", "not modelled: the model has no selection while a dialog is open");
}

/* ---- IFileSaveDialog's own methods (decision 0188): the engine's calls decide which are needed; the others stop by name ---- */
#define SAVE_STOP(m) void ss_imp_IFileSaveDialog_##m(void) { ss_stop("IFileSaveDialog::" #m, "not modelled: the engine has not been seen to call it (decision 0188)"); }
SAVE_STOP(SetSaveAsItem)
SAVE_STOP(SetProperties)
SAVE_STOP(SetCollectedProperties)
SAVE_STOP(GetProperties)
SAVE_STOP(ApplyProperties)

/* ---- CoCreateInstance ---- */
int ss_filedlg_serves_clsid(uint64_t rclsid)
{
    guid_t c;

    if (rclsid == 0) return 0;
    guid_read(rclsid, &c);
    if (!rows_present()) return 0;
    if (guid_eq(&c, &CLSID_FileSaveDialog)) return save_rows_present();   /* a build with decision 0178's rows only: the Save class stays unregistered as before */
    return guid_eq(&c, &CLSID_FileOpenDialog);
}

int ss_filedlg_cocreate(uint64_t rclsid, uint64_t punkouter, uint32_t clsctx, uint64_t riid, uint64_t ppv, uint32_t *hr)
{
    static const char api[] = "CoCreateInstance";
    guid_t c, i;
    char ct[40], it[40];
    obj *d;
    int is_save;

    (void)clsctx;
    if (rclsid == 0 || riid == 0) return 0;
    guid_read(rclsid, &c);
    guid_read(riid, &i);
    guid_text(&c, ct);
    guid_text(&i, it);
    is_save = guid_eq(&c, &CLSID_FileSaveDialog);
    if (!ss_filedlg_serves_clsid(rclsid)) return 0;
    if (punkouter != 0) { *hr = HR_CLASS_E_NOAGGREGATION; return 1; }
    if (!iid_is_save(&i, K_DIALOG, is_save)) ss_stop(api, is_save ? "CLSID_FileSaveDialog asked for an interface other than IUnknown / IModalWindow / IFileDialog / IFileSaveDialog: not modelled" : "CLSID_FileOpenDialog asked for an interface other than IUnknown / IModalWindow / IFileDialog / IFileOpenDialog: not modelled");
    d = obj_new(api, K_DIALOG);
    if (is_save) { vt_save_init(api); d->save = 1; d->vtbl = (uint64_t)(uintptr_t)vt_save; }
    ss_st(ppv, 8, (uint64_t)(uintptr_t)d);
    *hr = SS_HR_S_OK;
    return 1;
}

/* ---- shell items ---- */
void ss_imp_IShellItem_BindToHandler(void) { ss_stop("IShellItem::BindToHandler", "not modelled: no handler (BHID_*) of the shell is implemented"); }
void ss_imp_IShellItem_GetParent(void)
{
    static const char api[] = "IShellItem::GetParent";
    obj *it = self(api, K_ITEM);
    const uint16_t *b = base_name(it->path);
    size_t n = (size_t)(b - it->path);

    if (R[2] == 0) ss_stop(api, "ppsi is NULL: the page gives no behaviour");
    if (n <= 3) ss_stop(api, "the item is a drive root: the parent is the shell's 'This PC', which is not modelled");
    ss_st(R[2], 8, (uint64_t)(uintptr_t)item_new(api, it->path, n - 1 == 2 ? n : n - 1));   /* "C:\a" -> "C:\"; "C:\a\b" -> "C:\a" */
    R[0] = SS_HR_S_OK;
}
void ss_imp_IShellItem_GetDisplayName(void)
{
    static const char api[] = "IShellItem::GetDisplayName";
    obj *it = self(api, K_ITEM);
    uint32_t sigdn = (uint32_t)R[2];
    const uint16_t *s;
    char url[600];
    uint16_t *tmp = NULL;
    uint64_t p;
    size_t n;

    if (R[8] == 0) ss_stop(api, "ppszName is NULL: the page gives no behaviour");
    switch (sigdn) {
    case SIGDN_FILESYSPATH:
    case SIGDN_DESKTOPABSOLUTEPARSING:
    case SIGDN_DESKTOPABSOLUTEEDITING:
        s = it->path; break;   /* S-dlg1-sigdn: a file system item's desktop-absolute parsing/editing name is its path (the page does not give the strings) */
    case SIGDN_NORMALDISPLAY:
    case SIGDN_PARENTRELATIVEPARSING:
    case SIGDN_PARENTRELATIVEEDITING:
    case SIGDN_PARENTRELATIVE:
        s = base_name(it->path); break;   /* S-dlg1-sigdn: the name relative to the parent is the file name; the file name extension is shown (the user's Explorer option 'hide extensions' is not modelled) */
    case SIGDN_URL: {
        size_t i, k = 0;
        char a[300];
        w2a(it->path, a, sizeof a);
        k += (size_t)snprintf(url, sizeof url, "file:///");
        for (i = 0; a[i] && k + 4 < sizeof url; i++) url[k++] = a[i] == '\\' ? '/' : a[i];
        url[k] = '\0';
        tmp = wdup_utf8(url);
        s = tmp;
        break;   /* S-dlg1-sigdn: 'file:///C:/dir/name' without percent-encoding */
    }
    default:
        ss_stop(api, "a SIGDN value that the model does not produce (the page does not give the strings)");
    }
    n = ss_w_len(s);
    p = task_wstr(s, n);
    free(tmp);
    ss_st(R[8], 8, p);
    R[0] = SS_HR_S_OK;
}
void ss_imp_IShellItem_GetAttributes(void)
{
    static const char api[] = "IShellItem::GetAttributes";
    obj *it = self(api, K_ITEM);
    uint32_t mask = (uint32_t)R[2], have, a;

    if (R[8] == 0) ss_stop(api, "psfgaoAttribs is NULL: the page gives no behaviour");
    a = vfs_attrs(it->path);
    have = SFGAO_FILESYSTEM | ((a != 0xFFFFFFFFu && (a & ATTR_DIRECTORY)) ? SFGAO_FOLDER : SFGAO_STREAM);
    if (mask & ~(SFGAO_FILESYSTEM | SFGAO_FOLDER | SFGAO_STREAM)) ss_stop(api, "an SFGAO bit that the model does not answer (S-dlg1-sfgao: FILESYSTEM, FOLDER and STREAM only)");
    ss_st(R[8], 4, have & mask);
    R[0] = (have & mask) == mask ? SS_HR_S_OK : SS_HR_S_FALSE;
}
void ss_imp_IShellItem_Compare(void)
{
    static const char api[] = "IShellItem::Compare";
    obj *a = self(api, K_ITEM), *b = foreign(api, R[2], K_ITEM);
    int same;

    if (R[9] == 0) ss_stop(api, "piOrder is NULL: the page gives no behaviour");
    same = ss_w_icmp(a->path, ss_w_len(a->path), b->path, ss_w_len(b->path)) == 0;
    ss_st(R[9], 4, same ? 0u : 1u);
    R[0] = same ? SS_HR_S_OK : SS_HR_S_FALSE;
}

/* ---- shell item arrays ---- */
void ss_imp_IShellItemArray_BindToHandler(void) { ss_stop("IShellItemArray::BindToHandler", "not modelled"); }
void ss_imp_IShellItemArray_GetPropertyStore(void) { ss_stop("IShellItemArray::GetPropertyStore", "not modelled"); }
void ss_imp_IShellItemArray_GetPropertyDescriptionList(void) { ss_stop("IShellItemArray::GetPropertyDescriptionList", "not modelled"); }
void ss_imp_IShellItemArray_GetAttributes(void) { ss_stop("IShellItemArray::GetAttributes", "not modelled"); }
void ss_imp_IShellItemArray_GetCount(void)
{
    static const char api[] = "IShellItemArray::GetCount";
    obj *a = self(api, K_ARRAY);

    if (R[2] == 0) ss_stop(api, "pdwNumItems is NULL: the page gives no behaviour");
    ss_st(R[2], 4, a->nitems);
    R[0] = SS_HR_S_OK;
}
void ss_imp_IShellItemArray_GetItemAt(void)
{
    static const char api[] = "IShellItemArray::GetItemAt";
    obj *a = self(api, K_ARRAY);
    uint32_t idx = (uint32_t)R[2];

    if (R[8] == 0) ss_stop(api, "ppsi is NULL: the page gives no behaviour");
    ss_st(R[8], 8, 0);
    if (idx >= a->nitems) { R[0] = HR_E_FAIL; return; }   /* the page: 'returns E_FAIL if the requested index is out of bounds' */
    a->items[idx]->refs++;
    ss_st(R[8], 8, (uint64_t)(uintptr_t)a->items[idx]);
    R[0] = SS_HR_S_OK;
}
void ss_imp_IShellItemArray_EnumItems(void) { ss_stop("IShellItemArray::EnumItems", "not modelled"); }

/* ---- shell32 functions ---- */
void ss_imp_SHCreateItemFromParsingName(void)
{
    static const char api[] = "SHCreateItemFromParsingName";
    uint64_t pw = R[1], pbc = R[2], riid = R[8], ppv = R[9];
    uint16_t *w;
    size_t n;
    guid_t g;
    uint32_t a;

    if (pw == 0 || riid == 0 || ppv == 0) ss_stop(api, "NULL pszPath / riid / ppv: the page gives no behaviour");
    if (pbc != 0) ss_stop(api, "a bind context was passed: not modelled (the page leaves its effect to the data source)");
    ss_st(ppv, 8, 0);
    w = ss_w_read_alloc(api, pw, 32768, &n);
    guid_read(riid, &g);
    if (!guid_eq(&g, &IID_IShellItem)) ss_stop(api, "an interface other than IShellItem was asked (IShellItem2 is not modelled)");
    if (n < 3 || !((w[0] >= 'A' && w[0] <= 'Z') || (w[0] >= 'a' && w[0] <= 'z')) || w[1] != ':' || w[2] != '\\') ss_stop(api, "a parsing name that is not a drive-absolute file system path: the shell namespace is not modelled");
    while (n > 3 && w[n - 1] == '\\') w[--n] = 0;
    a = vfs_attrs(w);
    if (a == 0xFFFFFFFFu) {
        /* S-dlg1-parse-notfound (a guess of the real behaviour, not from a page): a path that does not exist gives HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND) */
        free(w);
        R[0] = HR_FILE_NOT_FOUND;
        return;
    }
    ss_st(ppv, 8, (uint64_t)(uintptr_t)item_new(api, w, n));
    free(w);
    R[0] = SS_HR_S_OK;
}

static const known_folder *known_folder_find(const guid_t *g)
{
    size_t i;

    for (i = 0; i < sizeof known_folders / sizeof known_folders[0]; i++)
        if (guid_eq(&known_folders[i].id, g)) return &known_folders[i];
    return NULL;
}

/* shell32!SHGetKnownFolderPath (Learn: HRESULT f(REFKNOWNFOLDERID rfid rcx, DWORD dwFlags rdx, HANDLE hToken r8, PWSTR *ppszPath r9)): the path has no trailing backslash, and the caller frees it with CoTaskMemFree.
 * The folders are the rows of known_folders. Every standard KNOWN_FOLDER_FLAG (shlobj.h) is accepted. KF_FLAG_CREATE makes a missing folder on the virtual volume (ss_vfs_make_dirs; Learn: "create the folder if it does not exist").
 * The other flags change nothing the guest can see: no redirection, alias or unexpansion exists in this environment, and no folder is verified. A bit that no standard value defines stops the run by name (the page gives no behaviour for it).
 * A GUID that the table does not hold gives HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND) and *ppszPath = NULL (S-kf-unknown: the page does not say what an unknown id gives; a folder without a file-system path in this
 * environment, such as the Control Panel, is not in the table). A NULL rfid or ppszPath gives E_INVALIDARG and writes nothing (S-kf-null: a choice; the page does not define it). A KF_FLAG_CREATE that fails gives
 * ERROR_INVALID_NAME for an invalid path and ERROR_PATH_NOT_FOUND for a path whose parent is a file, with *ppszPath = NULL. hToken other than NULL stops: another user's folders are not modelled. */
void ss_imp_SHGetKnownFolderPath(void)
{
    static const char api[] = "SHGetKnownFolderPath";
    uint64_t prfid = R[1], pp = R[9];
    uint32_t flags = (uint32_t)R[2];
    guid_t g;
    const known_folder *kf;
    char gt[40];
    uint16_t *w;
    int made;

    if (prfid == 0 || pp == 0) {
        R[0] = HR_E_INVALIDARG;
        return;
    }
    if (R[8] != 0) ss_stop(api, "hToken is not NULL: another user's folders are not modelled");
    if (flags & ~KF_FLAGS_STANDARD) ss_stop(api, "a KNOWN_FOLDER_FLAG bit that no standard value defines (dwFlags)");
    guid_read(prfid, &g);
    guid_text(&g, gt);
    kf = known_folder_find(&g);
    if (ss_win_api_trace_on && ss_win_api_trace_on()) fprintf(stderr, "shell-api: SHGetKnownFolderPath %s flags=%#x -> %s\n", gt, (unsigned)flags, kf != NULL ? kf->path : "(not in the table)");
    if (kf == NULL) {
        ss_st(pp, 8, 0);
        R[0] = HR_FILE_NOT_FOUND;
        return;
    }
    w = ss_w_from_ascii(kf->path);
    if (flags & KF_FLAG_CREATE) {
        made = ss_vfs_make_dirs(w);
        if (made != 0) {
            free(w);
            ss_st(pp, 8, 0);
            R[0] = made == 1 ? HR_INVALID_NAME : HR_PATH_NOT_FOUND;
            return;
        }
    }
    ss_st(pp, 8, task_wstr(w, ss_w_len(w)));
    free(w);
    R[0] = SS_HR_S_OK;
}

/* ---- SHGetFolderPathW/A and SHGetSpecialFolderPathW (Issue #3044): the folder of a csidl is the row of known_folders with that csidl ----
 * shell32!SHGetFolderPathW and shfolder!SHGetFolderPathW (one function; the ANSI form is SHGetFolderPathA): HRESULT f(HWND hwnd rcx, int csidl edx, HANDLE hToken r8, DWORD dwFlags r9d, LPWSTR pszPath [rsp+0x28] on entry).
 * The path has no trailing backslash and the buffer is MAX_PATH. CSIDL_FLAG_CREATE (0x8000, the bits above the value) makes the folder on the virtual volume, as KF_FLAG_CREATE does (the same HRESULT for a failure).
 * The other CSIDL_FLAG_* bits change nothing the guest can see. A csidl that the table does not hold (virtual folders such as CSIDL_DESKTOP, 0, included), a dwFlags other than SHGFP_TYPE_CURRENT (0) and SHGFP_TYPE_DEFAULT (1; both give the same path, nothing is redirected),
 * and a NULL pszPath give E_INVALIDARG and write nothing (S-csidl-unknown, S-csidl-flags: choices, the pages do not give the answer of each case). hToken other than NULL stops: access tokens are not modelled.
 * SHGetSpecialFolderPathW (ss_wall_vital.c) calls ss_env_folder_path with the same arguments and csidl | CSIDL_FLAG_CREATE when its fCreate is TRUE (R[9] on entry), so its fCreate makes the folder as CSIDL_FLAG_CREATE does.
 * The paths of the csidl rows are the ones the earlier csidl answers gave (CSIDL_FONTS 0x14 decision 0103, CSIDL_APPDATA 0x1a decision 0107, the rest decision 0126), except CSIDL_PROGRAM_FILESX86 (0x2a) and
 * CSIDL_PROGRAM_FILES_COMMONX86 (0x2c): they answer "C:\Program Files (x86)" and "C:\Program Files (x86)\Common Files" (the rows of decision 0183), not the 64-bit folders that decision 0126 gave. SHGetSpecialFolderLocation
 * and SHGetPathFromIDListW (ss_ole.c) answer the same csidl rows through ss_known_folder_csidl_path, so every csidl of the table has one path in every API. */
static const known_folder *known_folder_by_csidl(uint32_t csidl)
{
    size_t i;

    if (csidl == 0) return NULL;
    for (i = 0; i < sizeof known_folders / sizeof known_folders[0]; i++)
        if (known_folders[i].csidl == csidl) return &known_folders[i];
    return NULL;
}

const char *ss_known_folder_csidl_path(uint32_t csidl)
{
    const known_folder *kf;

    /* CSIDL_DESKTOP (0x00) is a virtual folder with no row: SHGetSpecialFolderLocation and SHGetPathFromIDListW answer it with the desktop folder (decision 0183) */
    if (csidl == 0x00u) return SS_VIRTUAL_USER_PROFILE_DIR "\\Desktop";
    kf = known_folder_by_csidl(csidl);
    return kf != NULL ? kf->path : NULL;
}

/* The path of a csidl with its flags, as UTF-16 in *path (the caller frees it); *path is NULL unless the result is S_OK. */
static uint32_t csidl_folder_path(uint32_t csidl, uint16_t **path)
{
    const known_folder *kf = known_folder_by_csidl(csidl & ~CSIDL_FLAG_MASK);
    uint16_t *w;
    int made;

    *path = NULL;
    w = ss_w_from_ascii(kf->path);
    if (csidl & CSIDL_FLAG_CREATE) {
        made = ss_vfs_make_dirs(w);
        if (made != 0) {
            free(w);
            return made == 1 ? HR_INVALID_NAME : HR_PATH_NOT_FOUND;
        }
    }
    *path = w;
    return SS_HR_S_OK;
}

/* The guest's SHGetFolderPathW (wide != 0) or SHGetFolderPathA: the arguments are in R[] (csidl R[2], hToken R[8], dwFlags R[9]) and the buffer in the fifth argument. */
static void folder_path_call(const char *api, int wide)
{
    uint32_t csidl = (uint32_t)R[2], flags = (uint32_t)R[9];
    uint64_t token = R[8], dst = ss_ld(R[4] + 0x28u, 8);
    unsigned unit = wide ? 2u : 1u;
    uint16_t *w;
    size_t i, n;
    char why[160];

    if (token != 0) {
        ss_warn_once(api, "hToken is not NULL: access tokens are not modelled: E_INVALIDARG (assumption)");
        R[0] = HR_E_INVALIDARG;
        return;
    }
    if (dst == 0) {
        ss_warn_once(api, "pszPath is NULL: the page does not define it: E_INVALIDARG (assumption)");
        R[0] = HR_E_INVALIDARG;
        return;
    }
    if (flags > SHGFP_TYPE_DEFAULT) {
        snprintf(why, sizeof why, "dwFlags %#x is neither SHGFP_TYPE_CURRENT (0) nor SHGFP_TYPE_DEFAULT (1): E_INVALIDARG (assumption)", flags);
        ss_warn_once(api, why);
        R[0] = HR_E_INVALIDARG;
        return;
    }
    if (known_folder_by_csidl(csidl & ~CSIDL_FLAG_MASK) == NULL) {
        snprintf(why, sizeof why, "csidl %#x is not answered (the known-folder table has no row for it): E_INVALIDARG (assumption)", csidl);
        ss_warn_once(api, why);
        R[0] = HR_E_INVALIDARG;
        return;
    }
    R[0] = csidl_folder_path(csidl, &w);
    if (w == NULL) return;
    n = ss_w_len(w);
    for (i = 0; i <= n; i++) ss_st(dst + (uint64_t)i * unit, unit, w[i]);
    free(w);
}

void ss_env_folder_path(const char *api)
{
    folder_path_call(api, 1);
}

void ss_env_folder_path_a(const char *api)
{
    folder_path_call(api, 0);
}

/* ---- comdlg32 (Issue #2435, wrp1): GetOpenFileNameW and GetSaveFileNameW ----
 * No native window is shown: the choice is the picker of IModalWindow::Show (pick_path), so the person chooses in the page's OPFS dialog (L-083, L-106), or the harness gives the choice as there.
 * OPENFILENAMEW on x64 (the members of the Learn page; the offsets follow their natural alignment, as in ss_wall_wrp1.c): lStructSize @0, hwndOwner @8, hInstance @16, lpstrFilter @24, lpstrCustomFilter @32,
 * nMaxCustFilter @40, nFilterIndex @44, lpstrFile @48, nMaxFile @56, lpstrFileTitle @64, nMaxFileTitle @72, lpstrInitialDir @80, lpstrTitle @88, Flags @96, nFileOffset @100 (WORD), nFileExtension @102 (WORD),
 * lpstrDefExt @104. Flags: the OFN_ values that the picker can hold have the values of the FOS_ flags above (the SDK header; the pages list the names with their values).
 * lpstrFilter: pairs of a description and a pattern, each NUL-terminated, the list ended by an empty string. Result: the full path in lpstrFile (nFileOffset: the file name, nFileExtension: the extension, 0 when there is
 * none); a multiple selection (OFN_ALLOWMULTISELECT with several files of one folder) is "folder NUL name NUL name NUL NUL". A result that does not fit (nMaxFile, nMaxFileTitle) makes the call FALSE without a
 * write: the page's FNERR_BUFFERTOOSMALL is not reported, because CommDlgExtendedError is not wired (S-wrp1-comdlg-err). A cancel is FALSE too (CommDlgExtendedError 0 on the page). */
#define OFN_OFF_FILTER 24u
#define OFN_OFF_FILTER_INDEX 44u
#define OFN_OFF_FILE 48u
#define OFN_OFF_MAX_FILE 56u
#define OFN_OFF_FILE_TITLE 64u
#define OFN_OFF_MAX_FILE_TITLE 72u
#define OFN_OFF_INITIAL_DIR 80u
#define OFN_OFF_TITLE 88u
#define OFN_OFF_FLAGS 96u
#define OFN_OFF_FILE_OFFSET 100u
#define OFN_OFF_FILE_EXTENSION 102u
#define OFN_OFF_DEF_EXT 104u
#define OFN_ALLOWMULTISELECT 0x200u
#define OFN_PICKED_FLAGS (FOS_OVERWRITEPROMPT | OFN_ALLOWMULTISELECT | FOS_PATHMUSTEXIST | FOS_FILEMUSTEXIST | FOS_NOREADONLYRETURN)

static void put_wchars(uint64_t dst, const uint16_t *s, size_t n)
{
    size_t i;

    for (i = 0; i < n; i++) ss_st(dst + 2u * i, 2, s[i]);
}

/* The filters of lpstrFilter as UTF-16 copies in the request; returns their number. */
static unsigned comdlg_filters(const char *api, uint64_t p, ss_filedlg_request *rq)
{
    unsigned k = 0;
    size_t n;

    while (p != 0 && ss_ld(p, 2) != 0) {
        if (k == SS_FILEDLG_MAX_FILTERS) ss_stop(api, "more filters than the request holds (SS_FILEDLG_MAX_FILTERS)");
        rq->filter_name[k] = ss_w_read_alloc(api, p, 32768, &n);
        p += 2u * (n + 1u);
        rq->filter_spec[k] = ss_w_read_alloc(api, p, 32768, &n);
        p += 2u * (n + 1u);
        k++;
    }
    return k;
}

static void comdlg_release(ss_filedlg_request *rq)
{
    unsigned i;

    free((void *)rq->title);
    free((void *)rq->folder);
    free((void *)rq->default_ext);
    free((void *)rq->file_name);
    for (i = 0; i < rq->nfilters; i++) {
        free((void *)rq->filter_name[i]);
        free((void *)rq->filter_spec[i]);
    }
}

/* lpstrFile's text on entry: at most nMaxFile units, and a NUL within them ends it (the call reads no further than its buffer). */
static uint16_t *comdlg_file_in(const char *api, uint64_t file, uint64_t maxfile)
{
    size_t n = 0, i;
    uint16_t *d;

    while (n < maxfile && ss_ld(file + 2u * n, 2) != 0) n++;
    d = malloc((n + 1) * sizeof *d);
    if (d == NULL) ss_stop(api, "out of memory");
    for (i = 0; i < n; i++) d[i] = (uint16_t)ss_ld(file + 2u * i, 2);
    d[n] = 0;
    return d;
}

static void comdlg_answer(const char *api, uint64_t ofn, int save)
{
    ss_filedlg_request rq;
    uint16_t **paths = NULL, *out = NULL;
    const uint16_t *first;
    unsigned n = 0, i;
    uint32_t flags;
    size_t need, maxfile, dirlen = 0, offset, title_max, pos;
    uint64_t file;
    int picked, multi;

    if (ofn == 0) ss_stop(api, "lpofn is NULL: the page gives no behaviour");
    file = ss_ld(ofn + OFN_OFF_FILE, 8);
    if (file == 0) ss_stop(api, "lpstrFile is NULL: the page gives no behaviour");
    maxfile = ss_ld(ofn + OFN_OFF_MAX_FILE, 4);
    memset(&rq, 0, sizeof rq);
    rq.save = save;
    flags = (uint32_t)ss_ld(ofn + OFN_OFF_FLAGS, 4);
    rq.options = flags & OFN_PICKED_FLAGS;
    rq.nfilters = comdlg_filters(api, ss_ld(ofn + OFN_OFF_FILTER, 8), &rq);
    rq.filter_index = (uint32_t)ss_ld(ofn + OFN_OFF_FILTER_INDEX, 4);
    if (rq.filter_index == 0) rq.filter_index = 1u;
    rq.title = wdup_guest(api, ss_ld(ofn + OFN_OFF_TITLE, 8));
    rq.folder = wdup_guest(api, ss_ld(ofn + OFN_OFF_INITIAL_DIR, 8));
    rq.default_ext = wdup_guest(api, ss_ld(ofn + OFN_OFF_DEF_EXT, 8));
    rq.file_name = comdlg_file_in(api, file, maxfile);
    picked = pick_path(&rq, &paths, &n);
    if (picked && n != 0 && picker == NULL && browser_type_index != 0) ss_st(ofn + OFN_OFF_FILTER_INDEX, 4, browser_type_index);
    if (!picked || n == 0) {
        comdlg_release(&rq);
        R[0] = 0;
        return;
    }
    if (save && n != 1) ss_stop(api, "the picker returned other than one path for a Save dialog");
    if (n > 1 && !(rq.options & FOS_ALLOWMULTISELECT)) ss_stop(api, "the picker returned several items for a dialog without OFN_ALLOWMULTISELECT");
    for (i = 0; i < n; i++) paths[i] = accept_pick(api, paths[i], &rq);
    comdlg_release(&rq);

    multi = n > 1;
    if (multi) {
        const uint16_t *b0 = base_name(paths[0]);

        if (b0 == paths[0]) ss_stop(api, "the selection has no folder (a drive-absolute guest path is expected)");
        dirlen = folder_len(paths[0]);
        need = dirlen + 2u;
        for (i = 0; i < n; i++) {
            const uint16_t *b = base_name(paths[i]);

            if (folder_len(paths[i]) != dirlen || memcmp(paths[i], paths[0], dirlen * sizeof *paths[0]) != 0) ss_stop(api, "the selection spans folders: a multiple selection of one folder is modelled");
            need += ss_w_len(b) + 1u;
        }
        first = b0;
        offset = dirlen + 1u;
    } else {
        first = base_name(paths[0]);
        need = ss_w_len(paths[0]) + 1u;
        offset = (size_t)(first - paths[0]);
    }
    title_max = ss_ld(ofn + OFN_OFF_MAX_FILE_TITLE, 4);
    if (need > maxfile || (ss_ld(ofn + OFN_OFF_FILE_TITLE, 8) != 0 && ss_w_len(first) + 1u > title_max)) {
        for (i = 0; i < n; i++) free(paths[i]);
        free(paths);
        R[0] = 0;
        return;
    }
    if (multi) {
        out = malloc(need * sizeof *out);
        if (out == NULL) ss_stop(api, "out of memory");
        memcpy(out, paths[0], dirlen * sizeof *out);
        out[dirlen] = 0;
        pos = dirlen + 1u;
        for (i = 0; i < n; i++) {
            const uint16_t *b = base_name(paths[i]);
            size_t l = ss_w_len(b);

            memcpy(out + pos, b, l * sizeof *out);
            out[pos + l] = 0;
            pos += l + 1u;
        }
        out[pos] = 0;
    } else {
        out = paths[0];
    }
    put_wchars(file, out, need);
    ss_st(ofn + OFN_OFF_FILE_OFFSET, 2, offset);
    {
        size_t fl = ss_w_len(first), k, dot = 0;

        for (k = 0; k < fl; k++) if (first[k] == '.') dot = k + 1u;
        ss_st(ofn + OFN_OFF_FILE_EXTENSION, 2, dot != 0 ? offset + dot : 0);
    }
    if (ss_ld(ofn + OFN_OFF_FILE_TITLE, 8) != 0) put_wchars(ss_ld(ofn + OFN_OFF_FILE_TITLE, 8), first, ss_w_len(first) + 1u);
    if (multi) free(out);
    for (i = 0; i < n; i++) free(paths[i]);
    free(paths);
    R[0] = 1;
}

/* comdlg32!GetOpenFileNameW: BOOL f(LPOPENFILENAMEW lpofn rcx). comdlg32!GetSaveFileNameW: the same structure; the picker's Save target (save_target: the folder must exist with FOS_PATHMUSTEXIST). */
void ss_imp_GetOpenFileNameW(void)
{
    comdlg_answer("GetOpenFileNameW", R[1], 0);
}

void ss_imp_GetSaveFileNameW(void)
{
    comdlg_answer("GetSaveFileNameW", R[1], 1);
}
