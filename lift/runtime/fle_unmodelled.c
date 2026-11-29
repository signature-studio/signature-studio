/* The imports of Shared\Python\python312.dll that have no value here (Issue #1386, the 6th attempt). Each one has a row in
 * lift/harness/seeds/ship7-imports.txt that names a function of this file, so a call of it stops the run by name:
 * "fle: <API>: <DLL>!<API>: the import is not modeled". Before, such a call stopped as "unsupported instruction at <VA>" with no
 * name. The stop is not a stub: the call is not answered. An import gets a value when its meaning is written (fle_crt.c, fle_env.c,
 * fle_event.c, fle_vfs.c); a row here is removed then. The reason for each group is in pm-work/findings/python312-imports.md (section 0). */
#include <stdint.h>
#include <stdio.h>

#include "fle_runtime.h"
#include "fle_env.h"

static void not_modelled(const char *dll, const char *api)
{
    char why[256];
    snprintf(why, sizeof why, "%s!%s: the import is not modeled", dll, api);
    fle_stop(api, why);
}

#define NOT_MODELLED(fn, dll) void fle_imp_##fn(void) { not_modelled(dll, #fn); }

/* kernel32.dll: the process, the pipe, the volume, the console and the handle-information calls (not modelled; each needs
 * an OS object that this virtual machine does not have, or a process that it does not run). */
NOT_MODELLED(RemoveVectoredExceptionHandler, "KERNEL32.dll")
NOT_MODELLED(AddVectoredExceptionHandler, "KERNEL32.dll")
NOT_MODELLED(FlushViewOfFile, "KERNEL32.dll")
NOT_MODELLED(CreateFileMappingA, "KERNEL32.dll")
NOT_MODELLED(OpenFileMappingA, "KERNEL32.dll")
NOT_MODELLED(FindFirstVolumeW, "KERNEL32.dll")
NOT_MODELLED(AddDllDirectory, "KERNEL32.dll")
NOT_MODELLED(RemoveDllDirectory, "KERNEL32.dll")
NOT_MODELLED(DeviceIoControl, "KERNEL32.dll")
NOT_MODELLED(CreatePipe, "KERNEL32.dll")
NOT_MODELLED(PssQuerySnapshot, "KERNEL32.dll")
NOT_MODELLED(CreateHardLinkW, "KERNEL32.dll")
NOT_MODELLED(OpenProcess, "KERNEL32.dll")
NOT_MODELLED(PssFreeSnapshot, "KERNEL32.dll")
NOT_MODELLED(GetDiskFreeSpaceExW, "KERNEL32.dll")
NOT_MODELLED(FindVolumeClose, "KERNEL32.dll")
NOT_MODELLED(GetVolumePathNamesForVolumeNameW, "KERNEL32.dll")
NOT_MODELLED(PssCaptureSnapshot, "KERNEL32.dll")
NOT_MODELLED(FindNextVolumeW, "KERNEL32.dll")
NOT_MODELLED(GenerateConsoleCtrlEvent, "KERNEL32.dll")
NOT_MODELLED(SetNamedPipeHandleState, "KERNEL32.dll")
NOT_MODELLED(WaitNamedPipeA, "KERNEL32.dll")
NOT_MODELLED(CreateNamedPipeA, "KERNEL32.dll")
NOT_MODELLED(InitializeProcThreadAttributeList, "KERNEL32.dll")
NOT_MODELLED(PeekNamedPipe, "KERNEL32.dll")
NOT_MODELLED(UpdateProcThreadAttribute, "KERNEL32.dll")
NOT_MODELLED(CancelIoEx, "KERNEL32.dll")
NOT_MODELLED(DeleteProcThreadAttributeList, "KERNEL32.dll")
NOT_MODELLED(GetOverlappedResult, "KERNEL32.dll")
NOT_MODELLED(CopyFile2, "KERNEL32.dll")
NOT_MODELLED(CreateProcessW, "KERNEL32.dll")
NOT_MODELLED(ConnectNamedPipe, "KERNEL32.dll")
NOT_MODELLED(GetNamedPipeHandleStateW, "KERNEL32.dll")

/* advapi32.dll: the registry's save, load and remote forms and the privileges (no hive file and no token here). */
NOT_MODELLED(RegDeleteKeyExW, "ADVAPI32.dll")
NOT_MODELLED(RegSaveKeyW, "ADVAPI32.dll")
NOT_MODELLED(RegLoadKeyW, "ADVAPI32.dll")
NOT_MODELLED(RegCreateKeyW, "ADVAPI32.dll")
NOT_MODELLED(RegConnectRegistryW, "ADVAPI32.dll")
NOT_MODELLED(LookupPrivilegeValueA, "ADVAPI32.dll")
NOT_MODELLED(AdjustTokenPrivileges, "ADVAPI32.dll")

/* VCRUNTIME140.dll: the C++ exception handler and the type_info list (no C++ module of the run builds them). */
NOT_MODELLED(__C_specific_handler, "VCRUNTIME140.dll")
NOT_MODELLED(__std_type_info_destroy_list, "VCRUNTIME140.dll")

/* api-ms-win-crt-stdio: the descriptor copies share one file object (not modelled here), and the file size is not changed. */
NOT_MODELLED(_chsize_s, "api-ms-win-crt-stdio-l1-1-0.dll")

/* api-ms-win-crt-runtime: the SEH filter of a DLL, the C exit and the shell command (the threads are in fle_thread.c). */
NOT_MODELLED(_seh_filter_dll, "api-ms-win-crt-runtime-l1-1-0.dll")
NOT_MODELLED(_wsystem, "api-ms-win-crt-runtime-l1-1-0.dll")

/* api-ms-win-crt-process: no other program is started in this virtual machine. */
NOT_MODELLED(_wexecv, "api-ms-win-crt-process-l1-1-0.dll")
NOT_MODELLED(_wspawnve, "api-ms-win-crt-process-l1-1-0.dll")
NOT_MODELLED(_wexecve, "api-ms-win-crt-process-l1-1-0.dll")
NOT_MODELLED(_wspawnv, "api-ms-win-crt-process-l1-1-0.dll")
NOT_MODELLED(_cwait, "api-ms-win-crt-process-l1-1-0.dll")

/* api-ms-win-crt-conio: the console (no console exists here). */
NOT_MODELLED(_ungetwch, "api-ms-win-crt-conio-l1-1-0.dll")
NOT_MODELLED(_getwche, "api-ms-win-crt-conio-l1-1-0.dll")
NOT_MODELLED(_putwch, "api-ms-win-crt-conio-l1-1-0.dll")
NOT_MODELLED(_getche, "api-ms-win-crt-conio-l1-1-0.dll")
NOT_MODELLED(_ungetch, "api-ms-win-crt-conio-l1-1-0.dll")
NOT_MODELLED(_getch, "api-ms-win-crt-conio-l1-1-0.dll")
NOT_MODELLED(_putch, "api-ms-win-crt-conio-l1-1-0.dll")
NOT_MODELLED(_getwch, "api-ms-win-crt-conio-l1-1-0.dll")

/* ws2_32.dll: the imports by ordinal (the name is "#n" in the import table). Sockets are not part of the virtual machine. */
void fle_imp_WS2_32_ord7(void) { not_modelled("WS2_32.dll", "#7"); }
void fle_imp_WS2_32_ord19(void) { not_modelled("WS2_32.dll", "#19"); }
void fle_imp_WS2_32_ord111(void) { not_modelled("WS2_32.dll", "#111"); }
