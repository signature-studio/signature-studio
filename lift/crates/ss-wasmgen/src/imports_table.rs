//! Import thunks that the runtime answers (runtime/ss_imports.c).
//!
//! A thunk is `jmp [IAT slot]`. When ss-decode names the slot (`Resolved::Import`,
//! as `dll!name`, from ss-pe's import table), and the name is in `TABLE`, the thunk
//! calls the runtime function and returns. The guest return address stays on the
//! stack for the caller's `ret`, as runtime/ss_imports.h describes. Any other
//! import keeps the unsupported path.
//!
//! A `call [IAT slot]` (or `call reg` with the slot's content, resolved to the same import) uses the
//! same row: `indirect::call` pushes the return VA, calls the same `ss_imp_*` and pops it, the
//! shape of every direct call (decision 0077). `lookup_call` gives the handler `call_imp:<API>`.
//!
//! Only APIs whose runtime function is implemented and recorded in
//! docs/decisions/ are listed here.

/// (DLL, API name, runtime function, handler name in `Stats::handled`)
const TABLE: &[(&str, &str, &str, &str)] = &[
    (
        "kernel32.dll",
        "GetCurrentThreadId",
        "ss_imp_GetCurrentThreadId",
        "jmp_imp:GetCurrentThreadId",
    ),
    ("kernel32.dll", "TlsAlloc", "ss_imp_TlsAlloc", "jmp_imp:TlsAlloc"),
    ("kernel32.dll", "LocalAlloc", "ss_imp_LocalAlloc", "jmp_imp:LocalAlloc"),
    (
        "kernel32.dll",
        "TlsSetValue",
        "ss_imp_TlsSetValue",
        "jmp_imp:TlsSetValue",
    ),
    (
        "kernel32.dll",
        "TlsGetValue",
        "ss_imp_TlsGetValue",
        "jmp_imp:TlsGetValue",
    ),
    (
        "kernel32.dll",
        "GetLastError",
        "ss_imp_GetLastError",
        "jmp_imp:GetLastError",
    ),
    (
        "kernel32.dll",
        "VerSetConditionMask",
        "ss_imp_VerSetConditionMask",
        "jmp_imp:VerSetConditionMask",
    ),
    ("kernel32.dll", "LocalFree", "ss_imp_LocalFree", "jmp_imp:LocalFree"),
    (
        "kernel32.dll",
        "VerifyVersionInfoW",
        "ss_imp_VerifyVersionInfoW",
        "jmp_imp:VerifyVersionInfoW",
    ),
    ("kernel32.dll", "GetVersion", "ss_imp_GetVersion", "jmp_imp:GetVersion"),
    (
        "kernel32.dll",
        "GetVersionExW",
        "ss_imp_GetVersionExW",
        "jmp_imp:GetVersionExW",
    ),
    (
        "kernel32.dll",
        "GetModuleHandleW",
        "ss_imp_GetModuleHandleW",
        "jmp_imp:GetModuleHandleW",
    ),
    (
        "kernel32.dll",
        "GetProcAddress",
        "ss_imp_GetProcAddress",
        "jmp_imp:GetProcAddress",
    ),
    ("kernel32.dll", "Sleep", "ss_imp_Sleep", "jmp_imp:Sleep"),
    (
        "kernel32.dll",
        "InitializeCriticalSection",
        "ss_imp_InitializeCriticalSection",
        "jmp_imp:InitializeCriticalSection",
    ),
    (
        "kernel32.dll",
        "EnterCriticalSection",
        "ss_imp_EnterCriticalSection",
        "jmp_imp:EnterCriticalSection",
    ),
    (
        "kernel32.dll",
        "LeaveCriticalSection",
        "ss_imp_LeaveCriticalSection",
        "jmp_imp:LeaveCriticalSection",
    ),
    (
        "kernel32.dll",
        "DeleteCriticalSection",
        "ss_imp_DeleteCriticalSection",
        "jmp_imp:DeleteCriticalSection",
    ),
    (
        "kernel32.dll",
        "GetTickCount",
        "ss_imp_GetTickCount",
        "jmp_imp:GetTickCount",
    ),
    ("winmm.dll", "timeGetTime", "ss_imp_timeGetTime", "jmp_imp:timeGetTime"),
    (
        "kernel32.dll",
        "QueryPerformanceCounter",
        "ss_imp_QueryPerformanceCounter",
        "jmp_imp:QueryPerformanceCounter",
    ),
    (
        "kernel32.dll",
        "QueryPerformanceFrequency",
        "ss_imp_QueryPerformanceFrequency",
        "jmp_imp:QueryPerformanceFrequency",
    ),
    (
        "kernel32.dll",
        "GetSystemInfo",
        "ss_imp_GetSystemInfo",
        "jmp_imp:GetSystemInfo",
    ),
    (
        "kernel32.dll",
        "VirtualAlloc",
        "ss_imp_VirtualAlloc",
        "jmp_imp:VirtualAlloc",
    ),
    (
        "kernel32.dll",
        "VirtualFree",
        "ss_imp_VirtualFree",
        "jmp_imp:VirtualFree",
    ),
    (
        "kernel32.dll",
        "GetProcessHeap",
        "ss_imp_GetProcessHeap",
        "jmp_imp:GetProcessHeap",
    ),
    ("kernel32.dll", "HeapAlloc", "ss_imp_HeapAlloc", "jmp_imp:HeapAlloc"),
    ("kernel32.dll", "HeapFree", "ss_imp_HeapFree", "jmp_imp:HeapFree"),
    (
        "kernel32.dll",
        "SetThreadLocale",
        "ss_imp_SetThreadLocale",
        "jmp_imp:SetThreadLocale",
    ),
    (
        "kernel32.dll",
        "GetThreadLocale",
        "ss_imp_GetThreadLocale",
        "jmp_imp:GetThreadLocale",
    ),
    (
        "kernel32.dll",
        "IsValidLocale",
        "ss_imp_IsValidLocale",
        "jmp_imp:IsValidLocale",
    ),
    (
        "kernel32.dll",
        "GetUserDefaultUILanguage",
        "ss_imp_GetUserDefaultUILanguage",
        "jmp_imp:GetUserDefaultUILanguage",
    ),
    (
        "kernel32.dll",
        "GetSystemDefaultUILanguage",
        "ss_imp_GetSystemDefaultUILanguage",
        "jmp_imp:GetSystemDefaultUILanguage",
    ),
    ("kernel32.dll", "GetACP", "ss_imp_GetACP", "jmp_imp:GetACP"),
    (
        "kernel32.dll",
        "IsDBCSLeadByteEx",
        "ss_imp_IsDBCSLeadByteEx",
        "jmp_imp:IsDBCSLeadByteEx",
    ),
    ("kernel32.dll", "GetCPInfo", "ss_imp_GetCPInfo", "jmp_imp:GetCPInfo"),
    (
        "kernel32.dll",
        "GetLocaleInfoW",
        "ss_imp_GetLocaleInfoW",
        "jmp_imp:GetLocaleInfoW",
    ),
    (
        "kernel32.dll",
        "LCMapStringW",
        "ss_imp_LCMapStringW",
        "jmp_imp:LCMapStringW",
    ),
    (
        "kernel32.dll",
        "CompareStringW",
        "ss_imp_CompareStringW",
        "jmp_imp:CompareStringW",
    ),
    (
        "kernel32.dll",
        "MultiByteToWideChar",
        "ss_imp_MultiByteToWideChar",
        "jmp_imp:MultiByteToWideChar",
    ),
    (
        "kernel32.dll",
        "WideCharToMultiByte",
        "ss_imp_WideCharToMultiByte",
        "jmp_imp:WideCharToMultiByte",
    ),
    // Virtual file system, registry and environment (decision 0018): runtime/ss_vfs.c, ss_reg.c, ss_env.c.
    (
        "kernel32.dll",
        "CreateFileW",
        "ss_imp_CreateFileW",
        "jmp_imp:CreateFileW",
    ),
    ("kernel32.dll", "ReadFile", "ss_imp_ReadFile", "jmp_imp:ReadFile"),
    ("kernel32.dll", "WriteFile", "ss_imp_WriteFile", "jmp_imp:WriteFile"),
    (
        "kernel32.dll",
        "CloseHandle",
        "ss_imp_CloseHandle",
        "jmp_imp:CloseHandle",
    ),
    (
        "kernel32.dll",
        "SetFilePointer",
        "ss_imp_SetFilePointer",
        "jmp_imp:SetFilePointer",
    ),
    (
        "kernel32.dll",
        "GetFileSize",
        "ss_imp_GetFileSize",
        "jmp_imp:GetFileSize",
    ),
    (
        "kernel32.dll",
        "SetFileTime",
        "ss_imp_SetFileTime",
        "jmp_imp:SetFileTime",
    ),
    (
        "kernel32.dll",
        "FindFirstFileW",
        "ss_imp_FindFirstFileW",
        "jmp_imp:FindFirstFileW",
    ),
    (
        "kernel32.dll",
        "FindNextFileW",
        "ss_imp_FindNextFileW",
        "jmp_imp:FindNextFileW",
    ),
    ("kernel32.dll", "FindClose", "ss_imp_FindClose", "jmp_imp:FindClose"),
    (
        "kernel32.dll",
        "GetFileAttributesW",
        "ss_imp_GetFileAttributesW",
        "jmp_imp:GetFileAttributesW",
    ),
    (
        "kernel32.dll",
        "GetFileAttributesExW",
        "ss_imp_GetFileAttributesExW",
        "jmp_imp:GetFileAttributesExW",
    ),
    (
        "kernel32.dll",
        "SetFileAttributesW",
        "ss_imp_SetFileAttributesW",
        "jmp_imp:SetFileAttributesW",
    ),
    (
        "kernel32.dll",
        "CreateDirectoryW",
        "ss_imp_CreateDirectoryW",
        "jmp_imp:CreateDirectoryW",
    ),
    (
        "kernel32.dll",
        "RemoveDirectoryW",
        "ss_imp_RemoveDirectoryW",
        "jmp_imp:RemoveDirectoryW",
    ),
    (
        "kernel32.dll",
        "DeleteFileW",
        "ss_imp_DeleteFileW",
        "jmp_imp:DeleteFileW",
    ),
    ("kernel32.dll", "CopyFileW", "ss_imp_CopyFileW", "jmp_imp:CopyFileW"),
    ("kernel32.dll", "MoveFileW", "ss_imp_MoveFileW", "jmp_imp:MoveFileW"),
    (
        "kernel32.dll",
        "GetFullPathNameW",
        "ss_imp_GetFullPathNameW",
        "jmp_imp:GetFullPathNameW",
    ),
    (
        "kernel32.dll",
        "GetCurrentDirectoryW",
        "ss_imp_GetCurrentDirectoryW",
        "jmp_imp:GetCurrentDirectoryW",
    ),
    (
        "kernel32.dll",
        "SetCurrentDirectoryW",
        "ss_imp_SetCurrentDirectoryW",
        "jmp_imp:SetCurrentDirectoryW",
    ),
    (
        "kernel32.dll",
        "GetTempPathW",
        "ss_imp_GetTempPathW",
        "jmp_imp:GetTempPathW",
    ),
    (
        "kernel32.dll",
        "GetModuleFileNameW",
        "ss_imp_GetModuleFileNameW",
        "jmp_imp:GetModuleFileNameW",
    ),
    (
        "kernel32.dll",
        "GetWindowsDirectoryW",
        "ss_imp_GetWindowsDirectoryW",
        "jmp_imp:GetWindowsDirectoryW",
    ),
    (
        "kernel32.dll",
        "GetSystemDirectoryW",
        "ss_imp_GetSystemDirectoryW",
        "jmp_imp:GetSystemDirectoryW",
    ),
    (
        "advapi32.dll",
        "RegOpenKeyExW",
        "ss_imp_RegOpenKeyExW",
        "jmp_imp:RegOpenKeyExW",
    ),
    (
        "advapi32.dll",
        "RegOpenKeyExA",
        "ss_imp_RegOpenKeyExA",
        "jmp_imp:RegOpenKeyExA",
    ),
    (
        "advapi32.dll",
        "RegQueryValueExW",
        "ss_imp_RegQueryValueExW",
        "jmp_imp:RegQueryValueExW",
    ),
    (
        "advapi32.dll",
        "RegCloseKey",
        "ss_imp_RegCloseKey",
        "jmp_imp:RegCloseKey",
    ),
    (
        "advapi32.dll",
        "RegCreateKeyExW",
        "ss_imp_RegCreateKeyExW",
        "jmp_imp:RegCreateKeyExW",
    ),
    (
        "advapi32.dll",
        "RegSetValueExW",
        "ss_imp_RegSetValueExW",
        "jmp_imp:RegSetValueExW",
    ),
    (
        "advapi32.dll",
        "RegEnumKeyExW",
        "ss_imp_RegEnumKeyExW",
        "jmp_imp:RegEnumKeyExW",
    ),
    (
        "advapi32.dll",
        "RegEnumValueW",
        "ss_imp_RegEnumValueW",
        "jmp_imp:RegEnumValueW",
    ),
    (
        "advapi32.dll",
        "RegDeleteKeyW",
        "ss_imp_RegDeleteKeyW",
        "jmp_imp:RegDeleteKeyW",
    ),
    (
        "advapi32.dll",
        "RegDeleteValueW",
        "ss_imp_RegDeleteValueW",
        "jmp_imp:RegDeleteValueW",
    ),
    (
        "advapi32.dll",
        "RegQueryInfoKeyW",
        "ss_imp_RegQueryInfoKeyW",
        "jmp_imp:RegQueryInfoKeyW",
    ),
    (
        "advapi32.dll",
        "RegFlushKey",
        "ss_imp_RegFlushKey",
        "jmp_imp:RegFlushKey",
    ),
    (
        "kernel32.dll",
        "GetEnvironmentVariableW",
        "ss_imp_GetEnvironmentVariableW",
        "jmp_imp:GetEnvironmentVariableW",
    ),
    (
        "kernel32.dll",
        "SetEnvironmentVariableW",
        "ss_imp_SetEnvironmentVariableW",
        "jmp_imp:SetEnvironmentVariableW",
    ),
    (
        "kernel32.dll",
        "ExpandEnvironmentStringsW",
        "ss_imp_ExpandEnvironmentStringsW",
        "jmp_imp:ExpandEnvironmentStringsW",
    ),
    (
        "kernel32.dll",
        "GetCommandLineW",
        "ss_imp_GetCommandLineW",
        "jmp_imp:GetCommandLineW",
    ),
    (
        "kernel32.dll",
        "GetStartupInfoW",
        "ss_imp_GetStartupInfoW",
        "jmp_imp:GetStartupInfoW",
    ),
    // Thread UI language (decision 0021): runtime/ss_uilang.c.
    (
        "kernel32.dll",
        "GetThreadUILanguage",
        "ss_imp_GetThreadUILanguage",
        "jmp_imp:GetThreadUILanguage",
    ),
    // Thread preferred UI languages (decision 0022): runtime/ss_uipref.c.
    (
        "kernel32.dll",
        "GetThreadPreferredUILanguages",
        "ss_imp_GetThreadPreferredUILanguages",
        "jmp_imp:GetThreadPreferredUILanguages",
    ),
    // Process and thread answers (decision 0020): runtime/ss_proc.c.
    (
        "kernel32.dll",
        "GetCurrentProcess",
        "ss_imp_GetCurrentProcess",
        "jmp_imp:GetCurrentProcess",
    ),
    (
        "kernel32.dll",
        "GetCurrentProcessId",
        "ss_imp_GetCurrentProcessId",
        "jmp_imp:GetCurrentProcessId",
    ),
    (
        "kernel32.dll",
        "GetCurrentThread",
        "ss_imp_GetCurrentThread",
        "jmp_imp:GetCurrentThread",
    ),
    (
        "kernel32.dll",
        "SetLastError",
        "ss_imp_SetLastError",
        "jmp_imp:SetLastError",
    ),
    (
        "kernel32.dll",
        "SetErrorMode",
        "ss_imp_SetErrorMode",
        "jmp_imp:SetErrorMode",
    ),
    (
        "kernel32.dll",
        "SetThreadErrorMode",
        "ss_imp_SetThreadErrorMode",
        "jmp_imp:SetThreadErrorMode",
    ),
    (
        "kernel32.dll",
        "SetPriorityClass",
        "ss_imp_SetPriorityClass",
        "jmp_imp:SetPriorityClass",
    ),
    (
        "kernel32.dll",
        "SetThreadPriority",
        "ss_imp_SetThreadPriority",
        "jmp_imp:SetThreadPriority",
    ),
    (
        "kernel32.dll",
        "SwitchToThread",
        "ss_imp_SwitchToThread",
        "jmp_imp:SwitchToThread",
    ),
    (
        "kernel32.dll",
        "OutputDebugStringW",
        "ss_imp_OutputDebugStringW",
        "jmp_imp:OutputDebugStringW",
    ),
    (
        "kernel32.dll",
        "ExitProcess",
        "ss_imp_ExitProcess",
        "jmp_imp:ExitProcess",
    ),
    (
        "kernel32.dll",
        "TerminateProcess",
        "ss_imp_TerminateProcess",
        "jmp_imp:TerminateProcess",
    ),
    (
        "kernel32.dll",
        "RaiseException",
        "ss_imp_RaiseException",
        "jmp_imp:RaiseException",
    ),
    // Emulated time, time zone and date (decision 0020): runtime/ss_time.c.
    (
        "kernel32.dll",
        "GetSystemTime",
        "ss_imp_GetSystemTime",
        "jmp_imp:GetSystemTime",
    ),
    (
        "kernel32.dll",
        "GetLocalTime",
        "ss_imp_GetLocalTime",
        "jmp_imp:GetLocalTime",
    ),
    (
        "kernel32.dll",
        "GetSystemTimeAsFileTime",
        "ss_imp_GetSystemTimeAsFileTime",
        "jmp_imp:GetSystemTimeAsFileTime",
    ),
    (
        "kernel32.dll",
        "GetTickCount64",
        "ss_imp_GetTickCount64",
        "jmp_imp:GetTickCount64",
    ),
    (
        "kernel32.dll",
        "GetTimeZoneInformation",
        "ss_imp_GetTimeZoneInformation",
        "jmp_imp:GetTimeZoneInformation",
    ),
    (
        "kernel32.dll",
        "FileTimeToSystemTime",
        "ss_imp_FileTimeToSystemTime",
        "jmp_imp:FileTimeToSystemTime",
    ),
    (
        "kernel32.dll",
        "SystemTimeToFileTime",
        "ss_imp_SystemTimeToFileTime",
        "jmp_imp:SystemTimeToFileTime",
    ),
    (
        "kernel32.dll",
        "FileTimeToLocalFileTime",
        "ss_imp_FileTimeToLocalFileTime",
        "jmp_imp:FileTimeToLocalFileTime",
    ),
    (
        "kernel32.dll",
        "LocalFileTimeToFileTime",
        "ss_imp_LocalFileTimeToFileTime",
        "jmp_imp:LocalFileTimeToFileTime",
    ),
    (
        "kernel32.dll",
        "SystemTimeToTzSpecificLocalTime",
        "ss_imp_SystemTimeToTzSpecificLocalTime",
        "jmp_imp:SystemTimeToTzSpecificLocalTime",
    ),
    (
        "kernel32.dll",
        "DosDateTimeToFileTime",
        "ss_imp_DosDateTimeToFileTime",
        "jmp_imp:DosDateTimeToFileTime",
    ),
    (
        "kernel32.dll",
        "FileTimeToDosDateTime",
        "ss_imp_FileTimeToDosDateTime",
        "jmp_imp:FileTimeToDosDateTime",
    ),
    (
        "kernel32.dll",
        "GetDateFormatW",
        "ss_imp_GetDateFormatW",
        "jmp_imp:GetDateFormatW",
    ),
    // Resources of the lifted DLL itself (decision 0025): runtime/ss_res.c.
    (
        "kernel32.dll",
        "FindResourceW",
        "ss_imp_FindResourceW",
        "jmp_imp:FindResourceW",
    ),
    (
        "kernel32.dll",
        "LoadResource",
        "ss_imp_LoadResource",
        "jmp_imp:LoadResource",
    ),
    (
        "kernel32.dll",
        "LockResource",
        "ss_imp_LockResource",
        "jmp_imp:LockResource",
    ),
    (
        "kernel32.dll",
        "SizeofResource",
        "ss_imp_SizeofResource",
        "jmp_imp:SizeofResource",
    ),
    ("user32.dll", "LoadStringW", "ss_imp_LoadStringW", "jmp_imp:LoadStringW"),
    // Library loader over the virtual module table and ImageNtHeader (decision 0029): runtime/ss_load.c, ss_imagehlp.c.
    (
        "kernel32.dll",
        "LoadLibraryA",
        "ss_imp_LoadLibraryA",
        "jmp_imp:LoadLibraryA",
    ),
    (
        "kernel32.dll",
        "LoadLibraryW",
        "ss_imp_LoadLibraryW",
        "jmp_imp:LoadLibraryW",
    ),
    (
        "kernel32.dll",
        "LoadLibraryExW",
        "ss_imp_LoadLibraryExW",
        "jmp_imp:LoadLibraryExW",
    ),
    (
        "kernel32.dll",
        "FreeLibrary",
        "ss_imp_FreeLibrary",
        "jmp_imp:FreeLibrary",
    ),
    (
        "kernel32.dll",
        "SetDllDirectoryW",
        "ss_imp_SetDllDirectoryW",
        "jmp_imp:SetDllDirectoryW",
    ),
    (
        "imagehlp.dll",
        "ImageNtHeader",
        "ss_imp_ImageNtHeader",
        "jmp_imp:ImageNtHeader",
    ),
    // user32 answers that need no window (decision 0030): runtime/ss_user_nowin.c.
    ("user32.dll", "CharLowerW", "ss_imp_CharLowerW", "jmp_imp:CharLowerW"),
    (
        "user32.dll",
        "CharLowerBuffW",
        "ss_imp_CharLowerBuffW",
        "jmp_imp:CharLowerBuffW",
    ),
    ("user32.dll", "CharUpperW", "ss_imp_CharUpperW", "jmp_imp:CharUpperW"),
    (
        "user32.dll",
        "CharUpperBuffW",
        "ss_imp_CharUpperBuffW",
        "jmp_imp:CharUpperBuffW",
    ),
    ("user32.dll", "CharNextW", "ss_imp_CharNextW", "jmp_imp:CharNextW"),
    ("user32.dll", "SetRect", "ss_imp_SetRect", "jmp_imp:SetRect"),
    (
        "user32.dll",
        "IntersectRect",
        "ss_imp_IntersectRect",
        "jmp_imp:IntersectRect",
    ),
    ("user32.dll", "OffsetRect", "ss_imp_OffsetRect", "jmp_imp:OffsetRect"),
    ("user32.dll", "UnionRect", "ss_imp_UnionRect", "jmp_imp:UnionRect"),
    (
        "user32.dll",
        "RegisterWindowMessageW",
        "ss_imp_RegisterWindowMessageW",
        "jmp_imp:RegisterWindowMessageW",
    ),
    (
        "user32.dll",
        "RegisterClipboardFormatW",
        "ss_imp_RegisterClipboardFormatW",
        "jmp_imp:RegisterClipboardFormatW",
    ),
    (
        "user32.dll",
        "GetClipboardFormatNameW",
        "ss_imp_GetClipboardFormatNameW",
        "jmp_imp:GetClipboardFormatNameW",
    ),
    // winmm: the MIDI devices of the page (Web MIDI, AUD-01) and multimedia-timer bookkeeping (decision 0030): runtime/ss_winmm.c.
    (
        "winmm.dll",
        "midiInGetNumDevs",
        "ss_imp_midiInGetNumDevs",
        "jmp_imp:midiInGetNumDevs",
    ),
    (
        "winmm.dll",
        "midiOutGetNumDevs",
        "ss_imp_midiOutGetNumDevs",
        "jmp_imp:midiOutGetNumDevs",
    ),
    (
        "winmm.dll",
        "midiInGetDevCapsW",
        "ss_imp_midiInGetDevCapsW",
        "jmp_imp:midiInGetDevCapsW",
    ),
    (
        "winmm.dll",
        "midiOutGetDevCapsW",
        "ss_imp_midiOutGetDevCapsW",
        "jmp_imp:midiOutGetDevCapsW",
    ),
    (
        "winmm.dll",
        "midiOutGetErrorTextW",
        "ss_imp_midiOutGetErrorTextW",
        "jmp_imp:midiOutGetErrorTextW",
    ),
    ("winmm.dll", "midiInOpen", "ss_imp_midiInOpen", "jmp_imp:midiInOpen"),
    ("winmm.dll", "midiOutOpen", "ss_imp_midiOutOpen", "jmp_imp:midiOutOpen"),
    ("winmm.dll", "midiInClose", "ss_imp_midiInClose", "jmp_imp:midiInClose"),
    (
        "winmm.dll",
        "midiOutClose",
        "ss_imp_midiOutClose",
        "jmp_imp:midiOutClose",
    ),
    ("winmm.dll", "midiInStart", "ss_imp_midiInStart", "jmp_imp:midiInStart"),
    ("winmm.dll", "midiInStop", "ss_imp_midiInStop", "jmp_imp:midiInStop"),
    ("winmm.dll", "midiInReset", "ss_imp_midiInReset", "jmp_imp:midiInReset"),
    (
        "winmm.dll",
        "midiOutReset",
        "ss_imp_midiOutReset",
        "jmp_imp:midiOutReset",
    ),
    (
        "winmm.dll",
        "midiOutShortMsg",
        "ss_imp_midiOutShortMsg",
        "jmp_imp:midiOutShortMsg",
    ),
    (
        "winmm.dll",
        "midiOutLongMsg",
        "ss_imp_midiOutLongMsg",
        "jmp_imp:midiOutLongMsg",
    ),
    (
        "winmm.dll",
        "midiInPrepareHeader",
        "ss_imp_midiInPrepareHeader",
        "jmp_imp:midiInPrepareHeader",
    ),
    (
        "winmm.dll",
        "midiInUnprepareHeader",
        "ss_imp_midiInUnprepareHeader",
        "jmp_imp:midiInUnprepareHeader",
    ),
    (
        "winmm.dll",
        "midiInAddBuffer",
        "ss_imp_midiInAddBuffer",
        "jmp_imp:midiInAddBuffer",
    ),
    (
        "winmm.dll",
        "midiOutPrepareHeader",
        "ss_imp_midiOutPrepareHeader",
        "jmp_imp:midiOutPrepareHeader",
    ),
    (
        "winmm.dll",
        "midiOutUnprepareHeader",
        "ss_imp_midiOutUnprepareHeader",
        "jmp_imp:midiOutUnprepareHeader",
    ),
    (
        "winmm.dll",
        "timeBeginPeriod",
        "ss_imp_timeBeginPeriod",
        "jmp_imp:timeBeginPeriod",
    ),
    (
        "winmm.dll",
        "timeEndPeriod",
        "ss_imp_timeEndPeriod",
        "jmp_imp:timeEndPeriod",
    ),
    (
        "winmm.dll",
        "timeGetDevCaps",
        "ss_imp_timeGetDevCaps",
        "jmp_imp:timeGetDevCaps",
    ),
    // Global memory, atoms, MulDiv, lstrlenW (decision 0024): runtime/ss_glob.c.
    (
        "kernel32.dll",
        "GlobalAlloc",
        "ss_imp_GlobalAlloc",
        "jmp_imp:GlobalAlloc",
    ),
    ("kernel32.dll", "GlobalFree", "ss_imp_GlobalFree", "jmp_imp:GlobalFree"),
    ("kernel32.dll", "GlobalLock", "ss_imp_GlobalLock", "jmp_imp:GlobalLock"),
    (
        "kernel32.dll",
        "GlobalUnlock",
        "ss_imp_GlobalUnlock",
        "jmp_imp:GlobalUnlock",
    ),
    ("kernel32.dll", "AddAtomW", "ss_imp_AddAtomW", "jmp_imp:AddAtomW"),
    ("kernel32.dll", "DeleteAtom", "ss_imp_DeleteAtom", "jmp_imp:DeleteAtom"),
    ("kernel32.dll", "FindAtomW", "ss_imp_FindAtomW", "jmp_imp:FindAtomW"),
    (
        "kernel32.dll",
        "GlobalAddAtomW",
        "ss_imp_GlobalAddAtomW",
        "jmp_imp:GlobalAddAtomW",
    ),
    (
        "kernel32.dll",
        "GlobalFindAtomW",
        "ss_imp_GlobalFindAtomW",
        "jmp_imp:GlobalFindAtomW",
    ),
    ("kernel32.dll", "MulDiv", "ss_imp_MulDiv", "jmp_imp:MulDiv"),
    ("kernel32.dll", "lstrlenW", "ss_imp_lstrlenW", "jmp_imp:lstrlenW"),
    // Volumes, standard handle, DuplicateHandle (decision 0024): runtime/ss_vol.c.
    (
        "kernel32.dll",
        "GetStdHandle",
        "ss_imp_GetStdHandle",
        "jmp_imp:GetStdHandle",
    ),
    (
        "kernel32.dll",
        "GetDriveTypeW",
        "ss_imp_GetDriveTypeW",
        "jmp_imp:GetDriveTypeW",
    ),
    (
        "kernel32.dll",
        "GetLogicalDrives",
        "ss_imp_GetLogicalDrives",
        "jmp_imp:GetLogicalDrives",
    ),
    (
        "kernel32.dll",
        "GetLogicalDriveStringsW",
        "ss_imp_GetLogicalDriveStringsW",
        "jmp_imp:GetLogicalDriveStringsW",
    ),
    (
        "kernel32.dll",
        "GetVolumeInformationW",
        "ss_imp_GetVolumeInformationW",
        "jmp_imp:GetVolumeInformationW",
    ),
    (
        "kernel32.dll",
        "QueryDosDeviceW",
        "ss_imp_QueryDosDeviceW",
        "jmp_imp:QueryDosDeviceW",
    ),
    (
        "kernel32.dll",
        "DuplicateHandle",
        "ss_imp_DuplicateHandle",
        "jmp_imp:DuplicateHandle",
    ),
    // Memory protection and file mapping (decision 0024): runtime/ss_vmap.c.
    (
        "kernel32.dll",
        "VirtualProtect",
        "ss_imp_VirtualProtect",
        "jmp_imp:VirtualProtect",
    ),
    (
        "kernel32.dll",
        "VirtualQuery",
        "ss_imp_VirtualQuery",
        "jmp_imp:VirtualQuery",
    ),
    (
        "kernel32.dll",
        "CreateFileMappingW",
        "ss_imp_CreateFileMappingW",
        "jmp_imp:CreateFileMappingW",
    ),
    (
        "kernel32.dll",
        "MapViewOfFile",
        "ss_imp_MapViewOfFile",
        "jmp_imp:MapViewOfFile",
    ),
    (
        "kernel32.dll",
        "UnmapViewOfFile",
        "ss_imp_UnmapViewOfFile",
        "jmp_imp:UnmapViewOfFile",
    ),
    // System information (decision 0034): runtime/ss_sysinfo.c. GetNativeSystemInfo, GetLogicalProcessorInformation and
    // IsWow64Process are delay-loaded by the DLL: they are reached through GetProcAddress (the response table), not a jmp thunk.
    (
        "kernel32.dll",
        "GetNativeSystemInfo",
        "ss_imp_GetNativeSystemInfo",
        "jmp_imp:GetNativeSystemInfo",
    ),
    (
        "kernel32.dll",
        "GetLogicalProcessorInformation",
        "ss_imp_GetLogicalProcessorInformation",
        "jmp_imp:GetLogicalProcessorInformation",
    ),
    (
        "kernel32.dll",
        "IsWow64Process",
        "ss_imp_IsWow64Process",
        "jmp_imp:IsWow64Process",
    ),
    (
        "kernel32.dll",
        "GlobalMemoryStatus",
        "ss_imp_GlobalMemoryStatus",
        "jmp_imp:GlobalMemoryStatus",
    ),
    (
        "kernel32.dll",
        "GetProcessAffinityMask",
        "ss_imp_GetProcessAffinityMask",
        "jmp_imp:GetProcessAffinityMask",
    ),
    (
        "kernel32.dll",
        "SetProcessAffinityMask",
        "ss_imp_SetProcessAffinityMask",
        "jmp_imp:SetProcessAffinityMask",
    ),
    // oleaut32 BSTR, VARIANT, SAFEARRAY, GetErrorInfo (decision 0037): runtime/ss_oleaut.c.
    (
        "oleaut32.dll",
        "SysAllocStringLen",
        "ss_imp_SysAllocStringLen",
        "jmp_imp:SysAllocStringLen",
    ),
    (
        "oleaut32.dll",
        "SysFreeString",
        "ss_imp_SysFreeString",
        "jmp_imp:SysFreeString",
    ),
    (
        "oleaut32.dll",
        "SysReAllocStringLen",
        "ss_imp_SysReAllocStringLen",
        "jmp_imp:SysReAllocStringLen",
    ),
    (
        "oleaut32.dll",
        "VariantInit",
        "ss_imp_VariantInit",
        "jmp_imp:VariantInit",
    ),
    (
        "oleaut32.dll",
        "VariantClear",
        "ss_imp_VariantClear",
        "jmp_imp:VariantClear",
    ),
    (
        "oleaut32.dll",
        "VariantCopy",
        "ss_imp_VariantCopy",
        "jmp_imp:VariantCopy",
    ),
    (
        "oleaut32.dll",
        "VariantCopyInd",
        "ss_imp_VariantCopyInd",
        "jmp_imp:VariantCopyInd",
    ),
    (
        "oleaut32.dll",
        "VariantChangeType",
        "ss_imp_VariantChangeType",
        "jmp_imp:VariantChangeType",
    ),
    (
        "oleaut32.dll",
        "SafeArrayCreate",
        "ss_imp_SafeArrayCreate",
        "jmp_imp:SafeArrayCreate",
    ),
    (
        "oleaut32.dll",
        "SafeArrayGetLBound",
        "ss_imp_SafeArrayGetLBound",
        "jmp_imp:SafeArrayGetLBound",
    ),
    (
        "oleaut32.dll",
        "SafeArrayGetUBound",
        "ss_imp_SafeArrayGetUBound",
        "jmp_imp:SafeArrayGetUBound",
    ),
    (
        "oleaut32.dll",
        "SafeArrayAccessData",
        "ss_imp_SafeArrayAccessData",
        "jmp_imp:SafeArrayAccessData",
    ),
    (
        "oleaut32.dll",
        "SafeArrayUnaccessData",
        "ss_imp_SafeArrayUnaccessData",
        "jmp_imp:SafeArrayUnaccessData",
    ),
    (
        "oleaut32.dll",
        "SafeArrayGetElement",
        "ss_imp_SafeArrayGetElement",
        "jmp_imp:SafeArrayGetElement",
    ),
    (
        "oleaut32.dll",
        "SafeArrayPutElement",
        "ss_imp_SafeArrayPutElement",
        "jmp_imp:SafeArrayPutElement",
    ),
    (
        "oleaut32.dll",
        "SafeArrayPtrOfIndex",
        "ss_imp_SafeArrayPtrOfIndex",
        "jmp_imp:SafeArrayPtrOfIndex",
    ),
    (
        "oleaut32.dll",
        "SafeArrayGetElemsize",
        "ss_imp_SafeArrayGetElemsize",
        "jmp_imp:SafeArrayGetElemsize",
    ),
    (
        "oleaut32.dll",
        "GetErrorInfo",
        "ss_imp_GetErrorInfo",
        "jmp_imp:GetErrorInfo",
    ),
    // ole32 COM initialization, task memory, CLSID strings, IsEqualGUID (decision 0037): runtime/ss_ole.c.
    (
        "ole32.dll",
        "CoInitialize",
        "ss_imp_CoInitialize",
        "jmp_imp:CoInitialize",
    ),
    (
        "ole32.dll",
        "CoUninitialize",
        "ss_imp_CoUninitialize",
        "jmp_imp:CoUninitialize",
    ),
    (
        "ole32.dll",
        "OleInitialize",
        "ss_imp_OleInitialize",
        "jmp_imp:OleInitialize",
    ),
    (
        "ole32.dll",
        "OleUninitialize",
        "ss_imp_OleUninitialize",
        "jmp_imp:OleUninitialize",
    ),
    (
        "ole32.dll",
        "CoTaskMemAlloc",
        "ss_imp_CoTaskMemAlloc",
        "jmp_imp:CoTaskMemAlloc",
    ),
    (
        "ole32.dll",
        "CoTaskMemFree",
        "ss_imp_CoTaskMemFree",
        "jmp_imp:CoTaskMemFree",
    ),
    (
        "ole32.dll",
        "StringFromCLSID",
        "ss_imp_StringFromCLSID",
        "jmp_imp:StringFromCLSID",
    ),
    (
        "ole32.dll",
        "ProgIDFromCLSID",
        "ss_imp_ProgIDFromCLSID",
        "jmp_imp:ProgIDFromCLSID",
    ),
    (
        "ole32.dll",
        "CLSIDFromString",
        "ss_imp_CLSIDFromString",
        "jmp_imp:CLSIDFromString",
    ),
    ("ole32.dll", "IsEqualGUID", "ss_imp_IsEqualGUID", "jmp_imp:IsEqualGUID"),
    // Event objects (decision 0050): runtime/ss_event.c. CloseHandle is answered by ss_vfs.c, which asks this file's hook.
    (
        "kernel32.dll",
        "CreateEventW",
        "ss_imp_CreateEventW",
        "jmp_imp:CreateEventW",
    ),
    ("kernel32.dll", "SetEvent", "ss_imp_SetEvent", "jmp_imp:SetEvent"),
    ("kernel32.dll", "ResetEvent", "ss_imp_ResetEvent", "jmp_imp:ResetEvent"),
    (
        "kernel32.dll",
        "WaitForSingleObject",
        "ss_imp_WaitForSingleObject",
        "jmp_imp:WaitForSingleObject",
    ),
    // The virtual screen DC, GetDC(NULL) only (decision 0053): runtime/ss_gdc.c.
    ("user32.dll", "GetDC", "ss_imp_GetDC", "jmp_imp:GetDC"),
    ("user32.dll", "ReleaseDC", "ss_imp_ReleaseDC", "jmp_imp:ReleaseDC"),
    (
        "gdi32.dll",
        "GetDeviceCaps",
        "ss_imp_GetDeviceCaps",
        "jmp_imp:GetDeviceCaps",
    ),
    // The virtual GDI object table (decision 0054): runtime/ss_gdi.c. Only the guest's forms are answered.
    (
        "gdi32.dll",
        "CreatePalette",
        "ss_imp_CreatePalette",
        "jmp_imp:CreatePalette",
    ),
    (
        "gdi32.dll",
        "DeleteObject",
        "ss_imp_DeleteObject",
        "jmp_imp:DeleteObject",
    ),
    (
        "gdi32.dll",
        "GetStockObject",
        "ss_imp_GetStockObject",
        "jmp_imp:GetStockObject",
    ),
    ("user32.dll", "LoadIconW", "ss_imp_LoadIconW", "jmp_imp:LoadIconW"),
    // msctf.dll is a virtual module (decision 0055). SetInputScope is found by GetProcAddress and stops by name when called.
    (
        "msctf.dll",
        "SetInputScope",
        "ss_imp_SetInputScope",
        "jmp_imp:SetInputScope",
    ),
    // Virtual system metrics (decision 0057): runtime/ss_sysmetrics.c. Only the indexes the guest uses and that have a decided value.
    (
        "user32.dll",
        "GetSystemMetrics",
        "ss_imp_GetSystemMetrics",
        "jmp_imp:GetSystemMetrics",
    ),
    // Virtual SystemParametersInfoW (decision 0058): runtime/ss_spi.c. The guest's uiActions are answered; every other uiAction and argument form fails with FALSE and ERROR_INVALID_PARAMETER (Issue #3388).
    (
        "user32.dll",
        "SystemParametersInfoW",
        "ss_imp_SystemParametersInfoW",
        "jmp_imp:SystemParametersInfoW",
    ),
    // Virtual standard cursor (decision 0059): runtime/ss_cursor.c. LoadCursorW(NULL, IDC_*) answers the eighteen standard identifiers; another identifier returns NULL (ERROR_RESOURCE_TYPE_NOT_FOUND); every other form stops by name.
    ("user32.dll", "LoadCursorW", "ss_imp_LoadCursorW", "jmp_imp:LoadCursorW"),
    // Virtual LoadImageW (decision 0061): runtime/ss_loadimage.c. IMAGE_CURSOR (32, 32) and IMAGE_ICON (0 or 32) with LR_SHARED and the standard identifiers; another identifier returns NULL (ERROR_RESOURCE_TYPE_NOT_FOUND); every other form stops by name.
    ("user32.dll", "LoadImageW", "ss_imp_LoadImageW", "jmp_imp:LoadImageW"),
    // Virtual input locale (decision 0063, provisional): runtime/ss_kbd.c. Only GetKeyboardLayout(0) is answered; every other idThread stops by name.
    (
        "user32.dll",
        "GetKeyboardLayout",
        "ss_imp_GetKeyboardLayout",
        "jmp_imp:GetKeyboardLayout",
    ),
    // Virtual monitor (decision 0065, provisional): runtime/ss_monitor.c. EnumDisplayMonitors(NULL, NULL, proc, data) calls the guest's callback through ss_call_guest (decision 0064); GetMonitorInfoW answers the one virtual monitor with MONITORINFO (cbSize 0x28). Every other form stops by name.
    (
        "user32.dll",
        "EnumDisplayMonitors",
        "ss_imp_EnumDisplayMonitors",
        "jmp_imp:EnumDisplayMonitors",
    ),
    (
        "user32.dll",
        "GetMonitorInfoW",
        "ss_imp_GetMonitorInfoW",
        "jmp_imp:GetMonitorInfoW",
    ),
    // Virtual system fonts (decision 0066, provisional): CreateFontIndirectW adds the kind "font" to the GDI object table of runtime/ss_gdi.c; the fonts of SPI_GETICONTITLELOGFONT / SPI_GETNONCLIENTMETRICS are in runtime/ss_spi.c.
    (
        "gdi32.dll",
        "CreateFontIndirectW",
        "ss_imp_CreateFontIndirectW",
        "jmp_imp:CreateFontIndirectW",
    ),
    // Virtual GetObjectW (decision 0068, provisional): runtime/ss_gdi.c. Only a live created font with c == 0x5c and a non-NULL pv is answered (the 92-byte LOGFONTW copy of decision 0066); every other form stops by name.
    ("gdi32.dll", "GetObjectW", "ss_imp_GetObjectW", "jmp_imp:GetObjectW"),
    // Virtual window class table (decision 0070, provisional): runtime/ss_class.c. RegisterClassW keeps a copy of the 72-byte WNDCLASSW (the window procedure is never called). GetClassInfoW and UnregisterClassW take a class name (UTF-16) or an atom for the lifted DLL (0x400000) and for any loaded module; a class that is not registered gives 0, and an hInstance that is neither stops by name.
    (
        "user32.dll",
        "RegisterClassW",
        "ss_imp_RegisterClassW",
        "jmp_imp:RegisterClassW",
    ),
    (
        "user32.dll",
        "GetClassInfoW",
        "ss_imp_GetClassInfoW",
        "jmp_imp:GetClassInfoW",
    ),
    // Virtual windows (decision 0071, provisional): runtime/ss_win.c. CreateWindowExW answers only the hidden WS_POPUP tool window of size 0 (the guest's AllocateHWnd) and sends WM_NCCREATE, WM_NCCALCSIZE, WM_CREATE to the window procedure through ss_call_guest (decision 0064); SetWindowLongPtrW answers GWLP_WNDPROC only; DefWindowProcW answers those three messages only. Every other form stops by name.
    (
        "user32.dll",
        "CreateWindowExW",
        "ss_imp_CreateWindowExW",
        "jmp_imp:CreateWindowExW",
    ),
    (
        "user32.dll",
        "SetWindowLongPtrW",
        "ss_imp_SetWindowLongPtrW",
        "jmp_imp:SetWindowLongPtrW",
    ),
    (
        "user32.dll",
        "DefWindowProcW",
        "ss_imp_DefWindowProcW",
        "jmp_imp:DefWindowProcW",
    ),
    // dsp_ippv2_x64.dll's KERNEL32 imports (decision 0078, provisional): the ones that DLL_PROCESS_ATTACH reaches are answered from the Learn
    // pages: InitializeCriticalSectionAndSpinCount, InitializeSListHead, InterlockedFlushSList (runtime/ss_sys.c), FlsAlloc, FlsFree,
    // FlsGetValue, FlsSetValue (ss_imports.c), GetCommandLineA, GetEnvironmentStringsW, FreeEnvironmentStringsW (ss_env.c), GetOEMCP,
    // IsValidCodePage (ss_locale.c). Two implemented functions are NOT rows, because an existing test asserts they are absent (decision 0078,
    // section 5): TlsFree (ss_imports.c; tests/imports_table.rs uses it as the "not in the table" name) and IsProcessorFeaturePresent
    // (ss_sysinfo.c; tests/sysinfo.rs asserts that GetProcAddress does not find it).
    (
        "kernel32.dll",
        "InitializeCriticalSectionAndSpinCount",
        "ss_imp_InitializeCriticalSectionAndSpinCount",
        "jmp_imp:InitializeCriticalSectionAndSpinCount",
    ),
    (
        "kernel32.dll",
        "InitializeSListHead",
        "ss_imp_InitializeSListHead",
        "jmp_imp:InitializeSListHead",
    ),
    (
        "kernel32.dll",
        "InterlockedFlushSList",
        "ss_imp_InterlockedFlushSList",
        "jmp_imp:InterlockedFlushSList",
    ),
    ("kernel32.dll", "FlsAlloc", "ss_imp_FlsAlloc", "jmp_imp:FlsAlloc"),
    ("kernel32.dll", "FlsFree", "ss_imp_FlsFree", "jmp_imp:FlsFree"),
    (
        "kernel32.dll",
        "FlsGetValue",
        "ss_imp_FlsGetValue",
        "jmp_imp:FlsGetValue",
    ),
    (
        "kernel32.dll",
        "FlsSetValue",
        "ss_imp_FlsSetValue",
        "jmp_imp:FlsSetValue",
    ),
    (
        "kernel32.dll",
        "GetCommandLineA",
        "ss_imp_GetCommandLineA",
        "jmp_imp:GetCommandLineA",
    ),
    (
        "kernel32.dll",
        "GetEnvironmentStringsW",
        "ss_imp_GetEnvironmentStringsW",
        "jmp_imp:GetEnvironmentStringsW",
    ),
    (
        "kernel32.dll",
        "FreeEnvironmentStringsW",
        "ss_imp_FreeEnvironmentStringsW",
        "jmp_imp:FreeEnvironmentStringsW",
    ),
    ("kernel32.dll", "GetOEMCP", "ss_imp_GetOEMCP", "jmp_imp:GetOEMCP"),
    (
        "kernel32.dll",
        "IsValidCodePage",
        "ss_imp_IsValidCodePage",
        "jmp_imp:IsValidCodePage",
    ),
    // The same DLL's names that are called only on error, exception, console or file-descriptor paths (or where no value is defined) stop by
    // name when called (decision 0078): runtime/ss_proc.c, ss_vol.c, ss_sys.c, ss_locale.c, ss_modules.c.
    (
        "kernel32.dll",
        "RtlCaptureContext",
        "ss_imp_RtlCaptureContext",
        "jmp_imp:RtlCaptureContext",
    ),
    (
        "kernel32.dll",
        "RtlLookupFunctionEntry",
        "ss_imp_RtlLookupFunctionEntry",
        "jmp_imp:RtlLookupFunctionEntry",
    ),
    (
        "kernel32.dll",
        "RtlVirtualUnwind",
        "ss_imp_RtlVirtualUnwind",
        "jmp_imp:RtlVirtualUnwind",
    ),
    (
        "kernel32.dll",
        "RtlUnwindEx",
        "ss_imp_RtlUnwindEx",
        "jmp_imp:RtlUnwindEx",
    ),
    (
        "kernel32.dll",
        "RtlPcToFileHeader",
        "ss_imp_RtlPcToFileHeader",
        "jmp_imp:RtlPcToFileHeader",
    ),
    (
        "kernel32.dll",
        "UnhandledExceptionFilter",
        "ss_imp_UnhandledExceptionFilter",
        "jmp_imp:UnhandledExceptionFilter",
    ),
    (
        "kernel32.dll",
        "SetUnhandledExceptionFilter",
        "ss_imp_SetUnhandledExceptionFilter",
        "jmp_imp:SetUnhandledExceptionFilter",
    ),
    (
        "kernel32.dll",
        "IsDebuggerPresent",
        "ss_imp_IsDebuggerPresent",
        "jmp_imp:IsDebuggerPresent",
    ),
    (
        "kernel32.dll",
        "EncodePointer",
        "ss_imp_EncodePointer",
        "jmp_imp:EncodePointer",
    ),
    (
        "kernel32.dll",
        "GetFileType",
        "ss_imp_GetFileType",
        "jmp_imp:GetFileType",
    ),
    (
        "kernel32.dll",
        "SetStdHandle",
        "ss_imp_SetStdHandle",
        "jmp_imp:SetStdHandle",
    ),
    (
        "kernel32.dll",
        "GetConsoleMode",
        "ss_imp_GetConsoleMode",
        "jmp_imp:GetConsoleMode",
    ),
    (
        "kernel32.dll",
        "GetConsoleOutputCP",
        "ss_imp_GetConsoleOutputCP",
        "jmp_imp:GetConsoleOutputCP",
    ),
    (
        "kernel32.dll",
        "WriteConsoleW",
        "ss_imp_WriteConsoleW",
        "jmp_imp:WriteConsoleW",
    ),
    (
        "kernel32.dll",
        "FlushFileBuffers",
        "ss_imp_FlushFileBuffers",
        "jmp_imp:FlushFileBuffers",
    ),
    (
        "kernel32.dll",
        "SetFilePointerEx",
        "ss_imp_SetFilePointerEx",
        "jmp_imp:SetFilePointerEx",
    ),
    (
        "kernel32.dll",
        "FindFirstFileExW",
        "ss_imp_FindFirstFileExW",
        "jmp_imp:FindFirstFileExW",
    ),
    ("kernel32.dll", "HeapSize", "ss_imp_HeapSize", "jmp_imp:HeapSize"),
    (
        "kernel32.dll",
        "HeapReAlloc",
        "ss_imp_HeapReAlloc",
        "jmp_imp:HeapReAlloc",
    ),
    (
        "kernel32.dll",
        "GetStringTypeW",
        "ss_imp_GetStringTypeW",
        "jmp_imp:GetStringTypeW",
    ),
    (
        "kernel32.dll",
        "GetModuleHandleExW",
        "ss_imp_GetModuleHandleExW",
        "jmp_imp:GetModuleHandleExW",
    ),
    // GetModuleHandleA (decision 0091): the same module table, handles and rules as GetModuleHandleW; a byte above 0x7F stops. Appended at the
    // end so that no existing row's pseudo-VA moves (decision 0015). runtime/ss_modules.c.
    (
        "kernel32.dll",
        "GetModuleHandleA",
        "ss_imp_GetModuleHandleA",
        "jmp_imp:GetModuleHandleA",
    ),
    // SRW locks and condition variables (decision 0092, provisional): a state table keyed by the lock's address; Wake does nothing; every
    // SleepConditionVariableSRW stops by name. Appended at the end so that no existing row's pseudo-VA moves (decision 0015). runtime/ss_sys.c.
    (
        "kernel32.dll",
        "AcquireSRWLockExclusive",
        "ss_imp_AcquireSRWLockExclusive",
        "jmp_imp:AcquireSRWLockExclusive",
    ),
    (
        "kernel32.dll",
        "ReleaseSRWLockExclusive",
        "ss_imp_ReleaseSRWLockExclusive",
        "jmp_imp:ReleaseSRWLockExclusive",
    ),
    (
        "kernel32.dll",
        "AcquireSRWLockShared",
        "ss_imp_AcquireSRWLockShared",
        "jmp_imp:AcquireSRWLockShared",
    ),
    (
        "kernel32.dll",
        "ReleaseSRWLockShared",
        "ss_imp_ReleaseSRWLockShared",
        "jmp_imp:ReleaseSRWLockShared",
    ),
    (
        "kernel32.dll",
        "WakeConditionVariable",
        "ss_imp_WakeConditionVariable",
        "jmp_imp:WakeConditionVariable",
    ),
    (
        "kernel32.dll",
        "WakeAllConditionVariable",
        "ss_imp_WakeAllConditionVariable",
        "jmp_imp:WakeAllConditionVariable",
    ),
    (
        "kernel32.dll",
        "SleepConditionVariableSRW",
        "ss_imp_SleepConditionVariableSRW",
        "jmp_imp:SleepConditionVariableSRW",
    ),
    // The deferred modules (decision 0096, provisional): the export names of blend2d.dll (1) and quickfontcache_x64.dll (10, all of them, in
    // the order of the export directory's ordinals). They are not imports of any lifted image: GetProcAddress on the handle of N = 33 or 34
    // (runtime/ss_modules.c) finds the row by its dll column and hands out the pseudo-VA, and calling it stops by name (ss_imp_deferred_*).
    // Appended at the end so that no existing row's pseudo-VA moves (decision 0015).
    (
        "blend2d.dll",
        "AggCreateInstance",
        "ss_imp_deferred_blend2d_AggCreateInstance",
        "jmp_imp:AggCreateInstance",
    ),
    (
        "quickfontcache_x64.dll",
        "dbkFCallWrapperAddr",
        "ss_imp_deferred_qfc_dbkFCallWrapperAddr",
        "jmp_imp:dbkFCallWrapperAddr",
    ),
    (
        "quickfontcache_x64.dll",
        "__dbk_fcall_wrapper",
        "ss_imp_deferred_qfc___dbk_fcall_wrapper",
        "jmp_imp:__dbk_fcall_wrapper",
    ),
    (
        "quickfontcache_x64.dll",
        "InitSharedPython",
        "ss_imp_deferred_qfc_InitSharedPython",
        "jmp_imp:InitSharedPython",
    ),
    (
        "quickfontcache_x64.dll",
        "CreateVST3Instance",
        "ss_imp_deferred_qfc_CreateVST3Instance",
        "jmp_imp:CreateVST3Instance",
    ),
    (
        "quickfontcache_x64.dll",
        "LoadSharedElastiqueDll",
        "ss_imp_deferred_qfc_LoadSharedElastiqueDll",
        "jmp_imp:LoadSharedElastiqueDll",
    ),
    (
        "quickfontcache_x64.dll",
        "AcquireSharedAnimTimer",
        "ss_imp_deferred_qfc_AcquireSharedAnimTimer",
        "jmp_imp:AcquireSharedAnimTimer",
    ),
    (
        "quickfontcache_x64.dll",
        "AcquireSharedThreadBank",
        "ss_imp_deferred_qfc_AcquireSharedThreadBank",
        "jmp_imp:AcquireSharedThreadBank",
    ),
    (
        "quickfontcache_x64.dll",
        "FontCache_GetStats",
        "ss_imp_deferred_qfc_FontCache_GetStats",
        "jmp_imp:FontCache_GetStats",
    ),
    (
        "quickfontcache_x64.dll",
        "FontCache_CleanUp",
        "ss_imp_deferred_qfc_FontCache_CleanUp",
        "jmp_imp:FontCache_CleanUp",
    ),
    (
        "quickfontcache_x64.dll",
        "FontCache_AcquireFont",
        "ss_imp_deferred_qfc_FontCache_AcquireFont",
        "jmp_imp:FontCache_AcquireFont",
    ),
    // Wall responses, first batch (decision 0098, provisional). Appended at the end so that no existing row's pseudo-VA moves (decision 0015).
    // msacm32!acmMetrics (runtime/ss_winmm.c): only (NULL, ACM_METRIC_MAX_SIZE_FORMAT, &dword) is answered; the largest WAVEFORMATEX is 18 bytes.
    ("msacm32.dll", "acmMetrics", "ss_imp_acmMetrics", "jmp_imp:acmMetrics"),
    // shell32!SHGetMalloc (runtime/ss_ole.c) returns S_OK and an IMalloc object over the task allocator. The next four rows are the slots of that
    // object's vtable, not exports: "IMalloc::Release", "IMalloc::Free", "IMalloc::DidAlloc" and "IMalloc::unimplemented" (the other six slots share it).
    // No import thunk can name them; they are rows only so that the lifted code reaches them through ss_dispatch (a GetProcAddress for such a name
    // in shell32.dll would find them too, which no guest does).
    (
        "shell32.dll",
        "SHGetMalloc",
        "ss_imp_SHGetMalloc",
        "jmp_imp:SHGetMalloc",
    ),
    (
        "shell32.dll",
        "IMalloc::Release",
        "ss_imp_IMalloc_Release",
        "jmp_imp:IMalloc::Release",
    ),
    (
        "shell32.dll",
        "IMalloc::Free",
        "ss_imp_IMalloc_Free",
        "jmp_imp:IMalloc::Free",
    ),
    (
        "shell32.dll",
        "IMalloc::DidAlloc",
        "ss_imp_IMalloc_DidAlloc",
        "jmp_imp:IMalloc::DidAlloc",
    ),
    (
        "shell32.dll",
        "IMalloc::unimplemented",
        "ss_imp_IMalloc_unimplemented",
        "jmp_imp:IMalloc::unimplemented",
    ),
    // user32!EnumDisplaySettingsW (runtime/ss_monitor.c): only (NULL, ENUM_CURRENT_SETTINGS) is answered, the current mode of the virtual display.
    (
        "user32.dll",
        "EnumDisplaySettingsW",
        "ss_imp_EnumDisplaySettingsW",
        "jmp_imp:EnumDisplaySettingsW",
    ),
    // user32!GetClipCursor (runtime/ss_cursor.c): the cursor is never confined, so the RECT is the screen.
    (
        "user32.dll",
        "GetClipCursor",
        "ss_imp_GetClipCursor",
        "jmp_imp:GetClipCursor",
    ),
    // gdi32!EnumFontFamiliesExW (runtime/ss_gdi.c): one virtual family, the system font of decision 0066, one callback call.
    (
        "gdi32.dll",
        "EnumFontFamiliesExW",
        "ss_imp_EnumFontFamiliesExW",
        "jmp_imp:EnumFontFamiliesExW",
    ),
    // version!GetFileVersionInfoSizeW (runtime/ss_vfs.c): a path that is not in the virtual file system has no version information (0 and 2 or 3).
    (
        "version.dll",
        "GetFileVersionInfoSizeW",
        "ss_imp_GetFileVersionInfoSizeW",
        "jmp_imp:GetFileVersionInfoSizeW",
    ),
    // Census wall batch 2 (decision 0099, provisional). These are the delay-loaded functions behind the two RaiseException(0xc06d007e / 7f)
    // walls: kernel32!GetSystemDefaultLocaleName (runtime/ss_locale.c) and shcore!GetProcessDpiAwareness (runtime/ss_proc.c; shcore.dll is
    // virtual module N = 35, after the deferred modules of decision 0096). Then the nine shell32 functions that the guest fetches by ordinal
    // (runtime/ss_modules.c: found by GetProcAddress, by ordinal or by name, and stop by name when called). Appended at the end so that no
    // existing row's pseudo-VA moves (decision 0015).
    (
        "kernel32.dll",
        "GetSystemDefaultLocaleName",
        "ss_imp_GetSystemDefaultLocaleName",
        "jmp_imp:GetSystemDefaultLocaleName",
    ),
    (
        "shcore.dll",
        "GetProcessDpiAwareness",
        "ss_imp_GetProcessDpiAwareness",
        "jmp_imp:GetProcessDpiAwareness",
    ),
    (
        "shell32.dll",
        "ILFindLastID",
        "ss_imp_ILFindLastID",
        "jmp_imp:ILFindLastID",
    ),
    (
        "shell32.dll",
        "ILRemoveLastID",
        "ss_imp_ILRemoveLastID",
        "jmp_imp:ILRemoveLastID",
    ),
    ("shell32.dll", "ILClone", "ss_imp_ILClone", "jmp_imp:ILClone"),
    (
        "shell32.dll",
        "ILCloneFirst",
        "ss_imp_ILCloneFirst",
        "jmp_imp:ILCloneFirst",
    ),
    ("shell32.dll", "ILIsEqual", "ss_imp_ILIsEqual", "jmp_imp:ILIsEqual"),
    ("shell32.dll", "ILCombine", "ss_imp_ILCombine", "jmp_imp:ILCombine"),
    ("shell32.dll", "ILGetSize", "ss_imp_ILGetSize", "jmp_imp:ILGetSize"),
    ("shell32.dll", "ILGetNext", "ss_imp_ILGetNext", "jmp_imp:ILGetNext"),
    ("shell32.dll", "ILFree", "ss_imp_ILFree", "jmp_imp:ILFree"),
    // Decision 0102 (provisional): answers for the walls of the 4-module measurement configuration, appended at the end (decision 0015).
    (
        "kernel32.dll",
        "GetVersionExA",
        "ss_imp_GetVersionExA",
        "jmp_imp:GetVersionExA",
    ),
    ("kernel32.dll", "HeapCreate", "ss_imp_HeapCreate", "jmp_imp:HeapCreate"),
    (
        "kernel32.dll",
        "HeapSetInformation",
        "ss_imp_HeapSetInformation",
        "jmp_imp:HeapSetInformation",
    ),
    (
        "kernel32.dll",
        "GetStartupInfoA",
        "ss_imp_GetStartupInfoA",
        "jmp_imp:GetStartupInfoA",
    ),
    (
        "kernel32.dll",
        "GetModuleFileNameA",
        "ss_imp_GetModuleFileNameA",
        "jmp_imp:GetModuleFileNameA",
    ),
    (
        "kernel32.dll",
        "GetEnvironmentStrings",
        "ss_imp_GetEnvironmentStrings",
        "jmp_imp:GetEnvironmentStrings",
    ),
    (
        "kernel32.dll",
        "FreeEnvironmentStringsA",
        "ss_imp_FreeEnvironmentStringsA",
        "jmp_imp:FreeEnvironmentStringsA",
    ),
    (
        "kernel32.dll",
        "DecodePointer",
        "ss_imp_DecodePointer",
        "jmp_imp:DecodePointer",
    ),
    (
        "kernel32.dll",
        "SetHandleCount",
        "ss_imp_SetHandleCount",
        "jmp_imp:SetHandleCount",
    ),
    // Decision 0103 (provisional): shell32!SHGetFolderPathW (runtime/ss_env.c), the font folder (CSIDL_FONTS) only, which the DllMain of the real
    // module quickfontcache_x64.dll asks for. Appended at the end so that no existing row's pseudo-VA moves (decision 0015). The other rows of
    // decision 0103 (GetVersionExA, GetModuleFileNameA, HeapCreate, HeapSetInformation, GetStartupInfoA, SetHandleCount, DecodePointer) were
    // already appended by decision 0102 and are not repeated.
    (
        "shell32.dll",
        "SHGetFolderPathW",
        "ss_imp_SHGetFolderPathW",
        "jmp_imp:SHGetFolderPathW",
    ),
    // gdi32!CreateBitmap (runtime/ss_gdi.c, decision 0106): the guest's monochrome cursor mask, no pixels kept.
    (
        "gdi32.dll",
        "CreateBitmap",
        "ss_imp_CreateBitmap",
        "jmp_imp:CreateBitmap",
    ),
    // Decision 0107 (provisional): shfolder.dll!SHGetFolderPathW, the same function as the shell32 row of decision 0103
    // (runtime/ss_env.c). Unit 830 and 880 fetch it with
    // LoadLibraryW(L"SHFolder.dll") + GetProcAddress and call the result without a NULL test; FLEngine also imports it directly (IAT 0x1971820,
    // thunk 0x4262e0). The handler name differs from the shell32 row so that the two thunks are counted apart. Appended at the end (after the
    // decision 0106 row) so that no existing row's pseudo-VA moves (decision 0015).
    (
        "shfolder.dll",
        "SHGetFolderPathW",
        "ss_imp_SHGetFolderPathW",
        "jmp_imp:SHFolder.SHGetFolderPathW",
    ),
    // Decision 0108 (provisional): the memory DC model of runtime/ss_gdi.c, 19 rows appended in this order. The first 14 answer (DC, bitmaps, DIB section, selection, colours, brush, halftone palette, system
    // colour 8, icon or cursor from bitmaps); the last 5 (BitBlt, PatBlt, FillRect, GetDIBits, RealizePalette) stop by name. Appended at the end so that no existing row's pseudo-VA moves (decision 0015).
    (
        "gdi32.dll",
        "CreateCompatibleDC",
        "ss_imp_CreateCompatibleDC",
        "jmp_imp:CreateCompatibleDC",
    ),
    ("gdi32.dll", "DeleteDC", "ss_imp_DeleteDC", "jmp_imp:DeleteDC"),
    (
        "gdi32.dll",
        "SelectObject",
        "ss_imp_SelectObject",
        "jmp_imp:SelectObject",
    ),
    (
        "gdi32.dll",
        "SelectPalette",
        "ss_imp_SelectPalette",
        "jmp_imp:SelectPalette",
    ),
    (
        "gdi32.dll",
        "CreateCompatibleBitmap",
        "ss_imp_CreateCompatibleBitmap",
        "jmp_imp:CreateCompatibleBitmap",
    ),
    (
        "gdi32.dll",
        "CreateDIBSection",
        "ss_imp_CreateDIBSection",
        "jmp_imp:CreateDIBSection",
    ),
    (
        "gdi32.dll",
        "GetDIBColorTable",
        "ss_imp_GetDIBColorTable",
        "jmp_imp:GetDIBColorTable",
    ),
    (
        "gdi32.dll",
        "SetDIBColorTable",
        "ss_imp_SetDIBColorTable",
        "jmp_imp:SetDIBColorTable",
    ),
    (
        "gdi32.dll",
        "SetTextColor",
        "ss_imp_SetTextColor",
        "jmp_imp:SetTextColor",
    ),
    ("gdi32.dll", "SetBkColor", "ss_imp_SetBkColor", "jmp_imp:SetBkColor"),
    (
        "gdi32.dll",
        "CreateBrushIndirect",
        "ss_imp_CreateBrushIndirect",
        "jmp_imp:CreateBrushIndirect",
    ),
    (
        "gdi32.dll",
        "CreateHalftonePalette",
        "ss_imp_CreateHalftonePalette",
        "jmp_imp:CreateHalftonePalette",
    ),
    ("user32.dll", "GetSysColor", "ss_imp_GetSysColor", "jmp_imp:GetSysColor"),
    (
        "user32.dll",
        "CreateIconIndirect",
        "ss_imp_CreateIconIndirect",
        "jmp_imp:CreateIconIndirect",
    ),
    ("gdi32.dll", "BitBlt", "ss_imp_BitBlt", "jmp_imp:BitBlt"),
    ("gdi32.dll", "PatBlt", "ss_imp_PatBlt", "jmp_imp:PatBlt"),
    ("user32.dll", "FillRect", "ss_imp_FillRect", "jmp_imp:FillRect"),
    ("gdi32.dll", "GetDIBits", "ss_imp_GetDIBits", "jmp_imp:GetDIBits"),
    (
        "gdi32.dll",
        "RealizePalette",
        "ss_imp_RealizePalette",
        "jmp_imp:RealizePalette",
    ),
    // Decision 0111 (provisional): the gdi32 and user32 calls of the ILTools chain that are not pixels (docs/decisions/0111-gdi-bulk.md). 96 rows appended in this order (decision 0015: no pseudo-VA moves).
    // The first 27 answer (DC attributes, the DC stack, solid brushes, pens, palette entries, icon and cursor objects, the cursor state; runtime/ss_gdi.c); the last 69 stop by name (rasterization, glyphs, regions, metafiles, system data).
    ("gdi32.dll", "MoveToEx", "ss_imp_MoveToEx", "jmp_imp:MoveToEx"),
    (
        "gdi32.dll",
        "GetCurrentPositionEx",
        "ss_imp_GetCurrentPositionEx",
        "jmp_imp:GetCurrentPositionEx",
    ),
    ("gdi32.dll", "SetBkMode", "ss_imp_SetBkMode", "jmp_imp:SetBkMode"),
    ("gdi32.dll", "SetROP2", "ss_imp_SetROP2", "jmp_imp:SetROP2"),
    ("gdi32.dll", "SetMapMode", "ss_imp_SetMapMode", "jmp_imp:SetMapMode"),
    (
        "gdi32.dll",
        "SetStretchBltMode",
        "ss_imp_SetStretchBltMode",
        "jmp_imp:SetStretchBltMode",
    ),
    (
        "gdi32.dll",
        "GetStretchBltMode",
        "ss_imp_GetStretchBltMode",
        "jmp_imp:GetStretchBltMode",
    ),
    (
        "gdi32.dll",
        "SetWindowOrgEx",
        "ss_imp_SetWindowOrgEx",
        "jmp_imp:SetWindowOrgEx",
    ),
    (
        "gdi32.dll",
        "GetWindowOrgEx",
        "ss_imp_GetWindowOrgEx",
        "jmp_imp:GetWindowOrgEx",
    ),
    (
        "gdi32.dll",
        "SetViewportOrgEx",
        "ss_imp_SetViewportOrgEx",
        "jmp_imp:SetViewportOrgEx",
    ),
    ("gdi32.dll", "LPtoDP", "ss_imp_LPtoDP", "jmp_imp:LPtoDP"),
    (
        "gdi32.dll",
        "SetBrushOrgEx",
        "ss_imp_SetBrushOrgEx",
        "jmp_imp:SetBrushOrgEx",
    ),
    (
        "gdi32.dll",
        "GetBrushOrgEx",
        "ss_imp_GetBrushOrgEx",
        "jmp_imp:GetBrushOrgEx",
    ),
    ("gdi32.dll", "SaveDC", "ss_imp_SaveDC", "jmp_imp:SaveDC"),
    ("gdi32.dll", "RestoreDC", "ss_imp_RestoreDC", "jmp_imp:RestoreDC"),
    ("gdi32.dll", "GdiFlush", "ss_imp_GdiFlush", "jmp_imp:GdiFlush"),
    ("gdi32.dll", "GetClipBox", "ss_imp_GetClipBox", "jmp_imp:GetClipBox"),
    (
        "gdi32.dll",
        "UnrealizeObject",
        "ss_imp_UnrealizeObject",
        "jmp_imp:UnrealizeObject",
    ),
    (
        "gdi32.dll",
        "CreateSolidBrush",
        "ss_imp_CreateSolidBrush",
        "jmp_imp:CreateSolidBrush",
    ),
    (
        "gdi32.dll",
        "CreatePenIndirect",
        "ss_imp_CreatePenIndirect",
        "jmp_imp:CreatePenIndirect",
    ),
    (
        "gdi32.dll",
        "GetPaletteEntries",
        "ss_imp_GetPaletteEntries",
        "jmp_imp:GetPaletteEntries",
    ),
    ("user32.dll", "DestroyIcon", "ss_imp_DestroyIcon", "jmp_imp:DestroyIcon"),
    (
        "user32.dll",
        "DestroyCursor",
        "ss_imp_DestroyCursor",
        "jmp_imp:DestroyCursor",
    ),
    ("user32.dll", "GetIconInfo", "ss_imp_GetIconInfo", "jmp_imp:GetIconInfo"),
    ("user32.dll", "SetCursor", "ss_imp_SetCursor", "jmp_imp:SetCursor"),
    ("user32.dll", "GetCursor", "ss_imp_GetCursor", "jmp_imp:GetCursor"),
    ("user32.dll", "ShowCursor", "ss_imp_ShowCursor", "jmp_imp:ShowCursor"),
    ("gdi32.dll", "LineTo", "ss_imp_LineTo", "jmp_imp:LineTo"),
    ("gdi32.dll", "Rectangle", "ss_imp_Rectangle", "jmp_imp:Rectangle"),
    ("gdi32.dll", "RoundRect", "ss_imp_RoundRect", "jmp_imp:RoundRect"),
    ("gdi32.dll", "Ellipse", "ss_imp_Ellipse", "jmp_imp:Ellipse"),
    ("gdi32.dll", "Pie", "ss_imp_Pie", "jmp_imp:Pie"),
    ("gdi32.dll", "Chord", "ss_imp_Chord", "jmp_imp:Chord"),
    ("gdi32.dll", "Arc", "ss_imp_Arc", "jmp_imp:Arc"),
    ("gdi32.dll", "ArcTo", "ss_imp_ArcTo", "jmp_imp:ArcTo"),
    ("gdi32.dll", "AngleArc", "ss_imp_AngleArc", "jmp_imp:AngleArc"),
    ("gdi32.dll", "Polyline", "ss_imp_Polyline", "jmp_imp:Polyline"),
    ("gdi32.dll", "Polygon", "ss_imp_Polygon", "jmp_imp:Polygon"),
    ("gdi32.dll", "PolyBezier", "ss_imp_PolyBezier", "jmp_imp:PolyBezier"),
    (
        "gdi32.dll",
        "PolyBezierTo",
        "ss_imp_PolyBezierTo",
        "jmp_imp:PolyBezierTo",
    ),
    (
        "gdi32.dll",
        "ExtFloodFill",
        "ss_imp_ExtFloodFill",
        "jmp_imp:ExtFloodFill",
    ),
    ("gdi32.dll", "FrameRgn", "ss_imp_FrameRgn", "jmp_imp:FrameRgn"),
    ("gdi32.dll", "GetPixel", "ss_imp_GetPixel", "jmp_imp:GetPixel"),
    ("gdi32.dll", "SetPixel", "ss_imp_SetPixel", "jmp_imp:SetPixel"),
    ("gdi32.dll", "SetPixelV", "ss_imp_SetPixelV", "jmp_imp:SetPixelV"),
    (
        "gdi32.dll",
        "GetBitmapBits",
        "ss_imp_GetBitmapBits",
        "jmp_imp:GetBitmapBits",
    ),
    ("gdi32.dll", "SetDIBits", "ss_imp_SetDIBits", "jmp_imp:SetDIBits"),
    (
        "gdi32.dll",
        "SetDIBitsToDevice",
        "ss_imp_SetDIBitsToDevice",
        "jmp_imp:SetDIBitsToDevice",
    ),
    (
        "gdi32.dll",
        "StretchDIBits",
        "ss_imp_StretchDIBits",
        "jmp_imp:StretchDIBits",
    ),
    ("gdi32.dll", "StretchBlt", "ss_imp_StretchBlt", "jmp_imp:StretchBlt"),
    ("gdi32.dll", "MaskBlt", "ss_imp_MaskBlt", "jmp_imp:MaskBlt"),
    (
        "gdi32.dll",
        "CreateDIBitmap",
        "ss_imp_CreateDIBitmap",
        "jmp_imp:CreateDIBitmap",
    ),
    ("gdi32.dll", "ExtTextOutW", "ss_imp_ExtTextOutW", "jmp_imp:ExtTextOutW"),
    (
        "gdi32.dll",
        "GetTextMetricsW",
        "ss_imp_GetTextMetricsW",
        "jmp_imp:GetTextMetricsW",
    ),
    (
        "gdi32.dll",
        "GetTextExtentPoint32W",
        "ss_imp_GetTextExtentPoint32W",
        "jmp_imp:GetTextExtentPoint32W",
    ),
    (
        "gdi32.dll",
        "GetTextExtentPointW",
        "ss_imp_GetTextExtentPointW",
        "jmp_imp:GetTextExtentPointW",
    ),
    (
        "gdi32.dll",
        "SelectClipRgn",
        "ss_imp_SelectClipRgn",
        "jmp_imp:SelectClipRgn",
    ),
    (
        "gdi32.dll",
        "ExtSelectClipRgn",
        "ss_imp_ExtSelectClipRgn",
        "jmp_imp:ExtSelectClipRgn",
    ),
    (
        "gdi32.dll",
        "IntersectClipRect",
        "ss_imp_IntersectClipRect",
        "jmp_imp:IntersectClipRect",
    ),
    (
        "gdi32.dll",
        "ExcludeClipRect",
        "ss_imp_ExcludeClipRect",
        "jmp_imp:ExcludeClipRect",
    ),
    ("gdi32.dll", "GetClipRgn", "ss_imp_GetClipRgn", "jmp_imp:GetClipRgn"),
    ("gdi32.dll", "RectVisible", "ss_imp_RectVisible", "jmp_imp:RectVisible"),
    (
        "gdi32.dll",
        "GetRandomRgn",
        "ss_imp_GetRandomRgn",
        "jmp_imp:GetRandomRgn",
    ),
    (
        "gdi32.dll",
        "CreateRectRgn",
        "ss_imp_CreateRectRgn",
        "jmp_imp:CreateRectRgn",
    ),
    (
        "gdi32.dll",
        "CreateRectRgnIndirect",
        "ss_imp_CreateRectRgnIndirect",
        "jmp_imp:CreateRectRgnIndirect",
    ),
    ("gdi32.dll", "SetRectRgn", "ss_imp_SetRectRgn", "jmp_imp:SetRectRgn"),
    ("gdi32.dll", "CombineRgn", "ss_imp_CombineRgn", "jmp_imp:CombineRgn"),
    ("gdi32.dll", "GetRgnBox", "ss_imp_GetRgnBox", "jmp_imp:GetRgnBox"),
    ("gdi32.dll", "OffsetRgn", "ss_imp_OffsetRgn", "jmp_imp:OffsetRgn"),
    ("gdi32.dll", "EqualRgn", "ss_imp_EqualRgn", "jmp_imp:EqualRgn"),
    (
        "gdi32.dll",
        "RectInRegion",
        "ss_imp_RectInRegion",
        "jmp_imp:RectInRegion",
    ),
    (
        "gdi32.dll",
        "GetRegionData",
        "ss_imp_GetRegionData",
        "jmp_imp:GetRegionData",
    ),
    (
        "gdi32.dll",
        "GetNearestPaletteIndex",
        "ss_imp_GetNearestPaletteIndex",
        "jmp_imp:GetNearestPaletteIndex",
    ),
    (
        "gdi32.dll",
        "ResizePalette",
        "ss_imp_ResizePalette",
        "jmp_imp:ResizePalette",
    ),
    (
        "gdi32.dll",
        "GetSystemPaletteEntries",
        "ss_imp_GetSystemPaletteEntries",
        "jmp_imp:GetSystemPaletteEntries",
    ),
    ("gdi32.dll", "GetDCOrgEx", "ss_imp_GetDCOrgEx", "jmp_imp:GetDCOrgEx"),
    (
        "gdi32.dll",
        "GetEnhMetaFileHeader",
        "ss_imp_GetEnhMetaFileHeader",
        "jmp_imp:GetEnhMetaFileHeader",
    ),
    (
        "gdi32.dll",
        "PlayEnhMetaFile",
        "ss_imp_PlayEnhMetaFile",
        "jmp_imp:PlayEnhMetaFile",
    ),
    (
        "gdi32.dll",
        "GetEnhMetaFileBits",
        "ss_imp_GetEnhMetaFileBits",
        "jmp_imp:GetEnhMetaFileBits",
    ),
    (
        "gdi32.dll",
        "GetEnhMetaFilePaletteEntries",
        "ss_imp_GetEnhMetaFilePaletteEntries",
        "jmp_imp:GetEnhMetaFilePaletteEntries",
    ),
    (
        "gdi32.dll",
        "GetWinMetaFileBits",
        "ss_imp_GetWinMetaFileBits",
        "jmp_imp:GetWinMetaFileBits",
    ),
    (
        "gdi32.dll",
        "GetEnhMetaFileDescriptionW",
        "ss_imp_GetEnhMetaFileDescriptionW",
        "jmp_imp:GetEnhMetaFileDescriptionW",
    ),
    (
        "gdi32.dll",
        "DeleteEnhMetaFile",
        "ss_imp_DeleteEnhMetaFile",
        "jmp_imp:DeleteEnhMetaFile",
    ),
    (
        "gdi32.dll",
        "SetEnhMetaFileBits",
        "ss_imp_SetEnhMetaFileBits",
        "jmp_imp:SetEnhMetaFileBits",
    ),
    (
        "gdi32.dll",
        "CopyEnhMetaFileW",
        "ss_imp_CopyEnhMetaFileW",
        "jmp_imp:CopyEnhMetaFileW",
    ),
    (
        "gdi32.dll",
        "SetWinMetaFileBits",
        "ss_imp_SetWinMetaFileBits",
        "jmp_imp:SetWinMetaFileBits",
    ),
    ("user32.dll", "FrameRect", "ss_imp_FrameRect", "jmp_imp:FrameRect"),
    ("user32.dll", "DrawEdge", "ss_imp_DrawEdge", "jmp_imp:DrawEdge"),
    (
        "user32.dll",
        "DrawFocusRect",
        "ss_imp_DrawFocusRect",
        "jmp_imp:DrawFocusRect",
    ),
    (
        "user32.dll",
        "DrawFrameControl",
        "ss_imp_DrawFrameControl",
        "jmp_imp:DrawFrameControl",
    ),
    ("user32.dll", "DrawTextW", "ss_imp_DrawTextW", "jmp_imp:DrawTextW"),
    ("user32.dll", "DrawTextExW", "ss_imp_DrawTextExW", "jmp_imp:DrawTextExW"),
    ("user32.dll", "DrawIcon", "ss_imp_DrawIcon", "jmp_imp:DrawIcon"),
    ("user32.dll", "DrawIconEx", "ss_imp_DrawIconEx", "jmp_imp:DrawIconEx"),
    ("user32.dll", "CreateIcon", "ss_imp_CreateIcon", "jmp_imp:CreateIcon"),
    ("user32.dll", "LoadBitmapW", "ss_imp_LoadBitmapW", "jmp_imp:LoadBitmapW"),
    // Decision 0112 (provisional): the machine-name wall of the census (units 830 and 880: kernel32!GetComputerNameExW, 26 call sites) and its neighbours, appended in this
    // order so that no existing row's pseudo-VA moves (decision 0015). GetComputerNameExW and GetComputerNameW (runtime/ss_env.c; both are imported by FLEngine), the
    // two version.dll calls behind GetFileVersionInfoSizeW (runtime/ss_vfs.c; GetFileVersionInfoW fails as the size call does, VerQueryValueW always stops by name),
    // kernel32!LocaleNameToLCID (runtime/ss_locale.c; a delay-loaded import of FLEngine, reached through GetProcAddress), and the two rows that no module imports at
    // HEAD (advapi32!GetUserNameW, kernel32!GetComputerNameExA; runtime/ss_env.c), kept last so that they can be dropped without moving the others.
    (
        "kernel32.dll",
        "GetComputerNameExW",
        "ss_imp_GetComputerNameExW",
        "jmp_imp:GetComputerNameExW",
    ),
    (
        "kernel32.dll",
        "GetComputerNameW",
        "ss_imp_GetComputerNameW",
        "jmp_imp:GetComputerNameW",
    ),
    (
        "version.dll",
        "GetFileVersionInfoW",
        "ss_imp_GetFileVersionInfoW",
        "jmp_imp:GetFileVersionInfoW",
    ),
    (
        "version.dll",
        "VerQueryValueW",
        "ss_imp_VerQueryValueW",
        "jmp_imp:VerQueryValueW",
    ),
    (
        "kernel32.dll",
        "LocaleNameToLCID",
        "ss_imp_LocaleNameToLCID",
        "jmp_imp:LocaleNameToLCID",
    ),
    (
        "advapi32.dll",
        "GetUserNameW",
        "ss_imp_GetUserNameW",
        "jmp_imp:GetUserNameW",
    ),
    (
        "kernel32.dll",
        "GetComputerNameExA",
        "ss_imp_GetComputerNameExA",
        "jmp_imp:GetComputerNameExA",
    ),
    // Decision 0116 (provisional): the walls of CreateFruityInstance (docs/decisions/0116-fruity-walls.md), appended in the order they were reached.
    // Wall 2: the Delphi helper f_63ab90 of FLEngine, SHGetSpecialFolderLocation + SHGetPathFromIDListW (runtime/ss_env.c; the PIDL is a CoTaskMemAlloc block).
    (
        "shell32.dll",
        "SHGetSpecialFolderLocation",
        "ss_imp_SHGetSpecialFolderLocation",
        "jmp_imp:SHGetSpecialFolderLocation",
    ),
    (
        "shell32.dll",
        "SHGetPathFromIDListW",
        "ss_imp_SHGetPathFromIDListW",
        "jmp_imp:SHGetPathFromIDListW",
    ),
    // Decision 0117 (provisional): wall 4 of CreateFruityInstance, the engine's check of its own DLL's Authenticode signature (docs/decisions/0117-winverifytrust-and-walls.md),
    // appended in the order the guest reaches them (runtime/ss_vfs.c). WinVerifyTrust answers 0 only for a path that has an ESTABLISHED claim in the table that the harness
    // registers (harness/authenticode_claims.h); with an empty table (every build whose harness registers nothing) every one of them stops by name.
    (
        "wintrust.dll",
        "WinVerifyTrust",
        "ss_imp_WinVerifyTrust",
        "jmp_imp:WinVerifyTrust",
    ),
    (
        "crypt32.dll",
        "CryptQueryObject",
        "ss_imp_CryptQueryObject",
        "jmp_imp:CryptQueryObject",
    ),
    (
        "crypt32.dll",
        "CryptMsgGetParam",
        "ss_imp_CryptMsgGetParam",
        "jmp_imp:CryptMsgGetParam",
    ),
    (
        "crypt32.dll",
        "CertFindCertificateInStore",
        "ss_imp_CertFindCertificateInStore",
        "jmp_imp:CertFindCertificateInStore",
    ),
    (
        "crypt32.dll",
        "CertGetNameStringW",
        "ss_imp_CertGetNameStringW",
        "jmp_imp:CertGetNameStringW",
    ),
    (
        "crypt32.dll",
        "CertFreeCertificateContext",
        "ss_imp_CertFreeCertificateContext",
        "jmp_imp:CertFreeCertificateContext",
    ),
    (
        "crypt32.dll",
        "CertCloseStore",
        "ss_imp_CertCloseStore",
        "jmp_imp:CertCloseStore",
    ),
    (
        "crypt32.dll",
        "CryptMsgClose",
        "ss_imp_CryptMsgClose",
        "jmp_imp:CryptMsgClose",
    ),
    // Wall 5 (after the signature check): the Delphi helper f_9df190 gets the user's UI language through a delay-loaded kernel32!GetUserPreferredUILanguages (runtime/ss_uipref.c).
    (
        "kernel32.dll",
        "GetUserPreferredUILanguages",
        "ss_imp_GetUserPreferredUILanguages",
        "jmp_imp:GetUserPreferredUILanguages",
    ),
    // Decision 0118 wall 7: CreateFruityInstance's helper f_11b2450 delay-loads rpcrt4!UuidCreate (rpcrt4.dll is virtual module N = 36; runtime/ss_proc.c).
    ("rpcrt4.dll", "UuidCreate", "ss_imp_UuidCreate", "jmp_imp:UuidCreate"),
    // Decision 0119 (provisional) wall 9: user32!SendMessageW and SetClassLongPtrW (runtime/ss_win.c). A hWnd that is not a live window of the virtual table (NULL) answers 0 and last error 1400 (a choice without a source).
    (
        "user32.dll",
        "SendMessageW",
        "ss_imp_SendMessageW",
        "jmp_imp:SendMessageW",
    ),
    (
        "user32.dll",
        "SetClassLongPtrW",
        "ss_imp_SetClassLongPtrW",
        "jmp_imp:SetClassLongPtrW",
    ),
    // Decision 0119 wall 11: the TApplication window delay-loads wtsapi32!WTSRegisterSessionNotification (wtsapi32.dll is virtual module N = 37; runtime/ss_win.c).
    (
        "wtsapi32.dll",
        "WTSRegisterSessionNotification",
        "ss_imp_WTSRegisterSessionNotification",
        "jmp_imp:WTSRegisterSessionNotification",
    ),
    // Decision 0119 wall 12: the TApplication window delay-loads uxtheme!BufferedPaintInit (uxtheme.dll is virtual module N = 38; runtime/ss_win.c).
    (
        "uxtheme.dll",
        "BufferedPaintInit",
        "ss_imp_BufferedPaintInit",
        "jmp_imp:BufferedPaintInit",
    ),
    // Decision 0119 wall 16: the TApplication window takes the system menu copy and deletes SC_MAXIMIZE, SC_SIZE, SC_MOVE (runtime/ss_win.c).
    (
        "user32.dll",
        "GetSystemMenu",
        "ss_imp_GetSystemMenu",
        "jmp_imp:GetSystemMenu",
    ),
    ("user32.dll", "DeleteMenu", "ss_imp_DeleteMenu", "jmp_imp:DeleteMenu"),
    // Decision 0119 wall 17: the TApplication window reads and writes its extended style and sets its text (runtime/ss_win.c).
    (
        "user32.dll",
        "GetWindowLongPtrW",
        "ss_imp_GetWindowLongPtrW",
        "jmp_imp:GetWindowLongPtrW",
    ),
    (
        "user32.dll",
        "SetWindowTextW",
        "ss_imp_SetWindowTextW",
        "jmp_imp:SetWindowTextW",
    ),
    // Decision 0122 (provisional): cooperative guest threads (runtime/ss_thread.c) and the message queues (runtime/ss_win.c), 15 rows appended in the order the walls reach them
    // (decision 0015: no pseudo-VA moves). CreateThread, ResumeThread, SuspendThread, ExitThread, GetExitCodeThread and WaitForMultipleObjects are kernel32 (ss_thread.c); the
    // message functions are user32 (ss_win.c); DwmFlush is dwmapi (virtual module N = 39, ss_modules.c; ss_thread.c).
    (
        "kernel32.dll",
        "CreateThread",
        "ss_imp_CreateThread",
        "jmp_imp:CreateThread",
    ),
    (
        "kernel32.dll",
        "ResumeThread",
        "ss_imp_ResumeThread",
        "jmp_imp:ResumeThread",
    ),
    (
        "kernel32.dll",
        "SuspendThread",
        "ss_imp_SuspendThread",
        "jmp_imp:SuspendThread",
    ),
    ("kernel32.dll", "ExitThread", "ss_imp_ExitThread", "jmp_imp:ExitThread"),
    (
        "kernel32.dll",
        "GetExitCodeThread",
        "ss_imp_GetExitCodeThread",
        "jmp_imp:GetExitCodeThread",
    ),
    ("dwmapi.dll", "DwmFlush", "ss_imp_DwmFlush", "jmp_imp:DwmFlush"),
    (
        "user32.dll",
        "PostMessageW",
        "ss_imp_PostMessageW",
        "jmp_imp:PostMessageW",
    ),
    ("user32.dll", "GetMessageW", "ss_imp_GetMessageW", "jmp_imp:GetMessageW"),
    (
        "user32.dll",
        "PeekMessageW",
        "ss_imp_PeekMessageW",
        "jmp_imp:PeekMessageW",
    ),
    ("user32.dll", "WaitMessage", "ss_imp_WaitMessage", "jmp_imp:WaitMessage"),
    (
        "user32.dll",
        "PostQuitMessage",
        "ss_imp_PostQuitMessage",
        "jmp_imp:PostQuitMessage",
    ),
    (
        "user32.dll",
        "TranslateMessage",
        "ss_imp_TranslateMessage",
        "jmp_imp:TranslateMessage",
    ),
    (
        "user32.dll",
        "DispatchMessageW",
        "ss_imp_DispatchMessageW",
        "jmp_imp:DispatchMessageW",
    ),
    (
        "kernel32.dll",
        "WaitForMultipleObjects",
        "ss_imp_WaitForMultipleObjects",
        "jmp_imp:WaitForMultipleObjects",
    ),
    (
        "user32.dll",
        "MsgWaitForMultipleObjects",
        "ss_imp_MsgWaitForMultipleObjects",
        "jmp_imp:MsgWaitForMultipleObjects",
    ),
    // Decision 0123 (provisional): window management, a state-only model (runtime/ss_win.c; UnregisterClassW in runtime/ss_class.c). 49 rows appended in the order of decision 0123's list (decision 0015: no pseudo-VA moves).
    (
        "user32.dll",
        "IsWindowVisible",
        "ss_imp_IsWindowVisible",
        "jmp_imp:IsWindowVisible",
    ),
    ("user32.dll", "ShowWindow", "ss_imp_ShowWindow", "jmp_imp:ShowWindow"),
    (
        "user32.dll",
        "SetWindowPos",
        "ss_imp_SetWindowPos",
        "jmp_imp:SetWindowPos",
    ),
    ("user32.dll", "MoveWindow", "ss_imp_MoveWindow", "jmp_imp:MoveWindow"),
    (
        "user32.dll",
        "GetWindowRect",
        "ss_imp_GetWindowRect",
        "jmp_imp:GetWindowRect",
    ),
    (
        "user32.dll",
        "GetClientRect",
        "ss_imp_GetClientRect",
        "jmp_imp:GetClientRect",
    ),
    (
        "user32.dll",
        "ClientToScreen",
        "ss_imp_ClientToScreen",
        "jmp_imp:ClientToScreen",
    ),
    (
        "user32.dll",
        "ScreenToClient",
        "ss_imp_ScreenToClient",
        "jmp_imp:ScreenToClient",
    ),
    (
        "user32.dll",
        "MapWindowPoints",
        "ss_imp_MapWindowPoints",
        "jmp_imp:MapWindowPoints",
    ),
    (
        "user32.dll",
        "EnableWindow",
        "ss_imp_EnableWindow",
        "jmp_imp:EnableWindow",
    ),
    (
        "user32.dll",
        "IsWindowEnabled",
        "ss_imp_IsWindowEnabled",
        "jmp_imp:IsWindowEnabled",
    ),
    ("user32.dll", "IsWindow", "ss_imp_IsWindow", "jmp_imp:IsWindow"),
    ("user32.dll", "GetParent", "ss_imp_GetParent", "jmp_imp:GetParent"),
    ("user32.dll", "GetWindow", "ss_imp_GetWindow", "jmp_imp:GetWindow"),
    ("user32.dll", "SetParent", "ss_imp_SetParent", "jmp_imp:SetParent"),
    ("user32.dll", "GetAncestor", "ss_imp_GetAncestor", "jmp_imp:GetAncestor"),
    (
        "user32.dll",
        "GetWindowThreadProcessId",
        "ss_imp_GetWindowThreadProcessId",
        "jmp_imp:GetWindowThreadProcessId",
    ),
    ("user32.dll", "SetFocus", "ss_imp_SetFocus", "jmp_imp:SetFocus"),
    ("user32.dll", "GetFocus", "ss_imp_GetFocus", "jmp_imp:GetFocus"),
    (
        "user32.dll",
        "SetActiveWindow",
        "ss_imp_SetActiveWindow",
        "jmp_imp:SetActiveWindow",
    ),
    (
        "user32.dll",
        "GetActiveWindow",
        "ss_imp_GetActiveWindow",
        "jmp_imp:GetActiveWindow",
    ),
    (
        "user32.dll",
        "GetForegroundWindow",
        "ss_imp_GetForegroundWindow",
        "jmp_imp:GetForegroundWindow",
    ),
    (
        "user32.dll",
        "SetForegroundWindow",
        "ss_imp_SetForegroundWindow",
        "jmp_imp:SetForegroundWindow",
    ),
    ("user32.dll", "SetCapture", "ss_imp_SetCapture", "jmp_imp:SetCapture"),
    ("user32.dll", "GetCapture", "ss_imp_GetCapture", "jmp_imp:GetCapture"),
    (
        "user32.dll",
        "ReleaseCapture",
        "ss_imp_ReleaseCapture",
        "jmp_imp:ReleaseCapture",
    ),
    (
        "user32.dll",
        "WindowFromPoint",
        "ss_imp_WindowFromPoint",
        "jmp_imp:WindowFromPoint",
    ),
    (
        "user32.dll",
        "GetCursorPos",
        "ss_imp_GetCursorPos",
        "jmp_imp:GetCursorPos",
    ),
    ("user32.dll", "FindWindowW", "ss_imp_FindWindowW", "jmp_imp:FindWindowW"),
    (
        "user32.dll",
        "UnregisterClassW",
        "ss_imp_UnregisterClassW",
        "jmp_imp:UnregisterClassW",
    ),
    ("user32.dll", "SetTimer", "ss_imp_SetTimer", "jmp_imp:SetTimer"),
    ("user32.dll", "KillTimer", "ss_imp_KillTimer", "jmp_imp:KillTimer"),
    (
        "user32.dll",
        "InvalidateRect",
        "ss_imp_InvalidateRect",
        "jmp_imp:InvalidateRect",
    ),
    (
        "user32.dll",
        "ValidateRect",
        "ss_imp_ValidateRect",
        "jmp_imp:ValidateRect",
    ),
    (
        "user32.dll",
        "UpdateWindow",
        "ss_imp_UpdateWindow",
        "jmp_imp:UpdateWindow",
    ),
    ("user32.dll", "BeginPaint", "ss_imp_BeginPaint", "jmp_imp:BeginPaint"),
    ("user32.dll", "EndPaint", "ss_imp_EndPaint", "jmp_imp:EndPaint"),
    ("user32.dll", "EnumWindows", "ss_imp_EnumWindows", "jmp_imp:EnumWindows"),
    (
        "user32.dll",
        "DestroyWindow",
        "ss_imp_DestroyWindow",
        "jmp_imp:DestroyWindow",
    ),
    ("user32.dll", "IsChild", "ss_imp_IsChild", "jmp_imp:IsChild"),
    ("user32.dll", "IsIconic", "ss_imp_IsIconic", "jmp_imp:IsIconic"),
    ("user32.dll", "IsZoomed", "ss_imp_IsZoomed", "jmp_imp:IsZoomed"),
    (
        "user32.dll",
        "GetDesktopWindow",
        "ss_imp_GetDesktopWindow",
        "jmp_imp:GetDesktopWindow",
    ),
    (
        "user32.dll",
        "GetTopWindow",
        "ss_imp_GetTopWindow",
        "jmp_imp:GetTopWindow",
    ),
    (
        "user32.dll",
        "BringWindowToTop",
        "ss_imp_BringWindowToTop",
        "jmp_imp:BringWindowToTop",
    ),
    (
        "user32.dll",
        "GetWindowTextW",
        "ss_imp_GetWindowTextW",
        "jmp_imp:GetWindowTextW",
    ),
    (
        "user32.dll",
        "EnumChildWindows",
        "ss_imp_EnumChildWindows",
        "jmp_imp:EnumChildWindows",
    ),
    (
        "user32.dll",
        "EnumThreadWindows",
        "ss_imp_EnumThreadWindows",
        "jmp_imp:EnumThreadWindows",
    ),
    (
        "user32.dll",
        "GetUpdateRect",
        "ss_imp_GetUpdateRect",
        "jmp_imp:GetUpdateRect",
    ),
    // Decision 0123 wall 26: FreeResource (runtime/ss_res.c) always returns FALSE.
    (
        "kernel32.dll",
        "FreeResource",
        "ss_imp_FreeResource",
        "jmp_imp:FreeResource",
    ),
    // Decision 0123 wall 29: the VCL window procedure asks IsWindowUnicode; GetClassNameW is its sibling (runtime/ss_win.c).
    (
        "user32.dll",
        "IsWindowUnicode",
        "ss_imp_IsWindowUnicode",
        "jmp_imp:IsWindowUnicode",
    ),
    (
        "user32.dll",
        "GetClassNameW",
        "ss_imp_GetClassNameW",
        "jmp_imp:GetClassNameW",
    ),
    // Decision 0123 wall 30: the VCL window procedure keeps its object in the window's property list (R7).
    ("user32.dll", "SetPropW", "ss_imp_SetPropW", "jmp_imp:SetPropW"),
    ("user32.dll", "GetPropW", "ss_imp_GetPropW", "jmp_imp:GetPropW"),
    ("user32.dll", "RemovePropW", "ss_imp_RemovePropW", "jmp_imp:RemovePropW"),
    // Decision 0123 wall 32: the VCL window procedure passes the messages it does not handle to the previous procedure.
    (
        "user32.dll",
        "CallWindowProcW",
        "ss_imp_CallWindowProcW",
        "jmp_imp:CallWindowProcW",
    ),
    // Decision 0123 wall 33: the form's Menu property (NULL only: menus are not modelled).
    ("user32.dll", "SetMenu", "ss_imp_SetMenu", "jmp_imp:SetMenu"),
    ("user32.dll", "GetMenu", "ss_imp_GetMenu", "jmp_imp:GetMenu"),
    ("user32.dll", "DrawMenuBar", "ss_imp_DrawMenuBar", "jmp_imp:DrawMenuBar"),
    // Decision 0123 wall 36: flat scroll bars (comctl32, runtime/ss_win.c, state only).
    (
        "comctl32.dll",
        "InitializeFlatSB",
        "ss_imp_InitializeFlatSB",
        "jmp_imp:InitializeFlatSB",
    ),
    (
        "comctl32.dll",
        "FlatSB_SetScrollProp",
        "ss_imp_FlatSB_SetScrollProp",
        "jmp_imp:FlatSB_SetScrollProp",
    ),
    // Decision 0123 wall 37: the rest of the flat scroll bar family and the standard scroll bar information (state only).
    (
        "comctl32.dll",
        "FlatSB_SetScrollInfo",
        "ss_imp_FlatSB_SetScrollInfo",
        "jmp_imp:FlatSB_SetScrollInfo",
    ),
    (
        "comctl32.dll",
        "FlatSB_GetScrollInfo",
        "ss_imp_FlatSB_GetScrollInfo",
        "jmp_imp:FlatSB_GetScrollInfo",
    ),
    (
        "comctl32.dll",
        "FlatSB_SetScrollPos",
        "ss_imp_FlatSB_SetScrollPos",
        "jmp_imp:FlatSB_SetScrollPos",
    ),
    (
        "comctl32.dll",
        "FlatSB_GetScrollPos",
        "ss_imp_FlatSB_GetScrollPos",
        "jmp_imp:FlatSB_GetScrollPos",
    ),
    (
        "user32.dll",
        "SetScrollInfo",
        "ss_imp_SetScrollInfo",
        "jmp_imp:SetScrollInfo",
    ),
    (
        "user32.dll",
        "GetScrollInfo",
        "ss_imp_GetScrollInfo",
        "jmp_imp:GetScrollInfo",
    ),
    // Decision 0123 wall 38: the show state and the restored rectangle of a window (runtime/ss_win.c, state only).
    (
        "user32.dll",
        "GetWindowPlacement",
        "ss_imp_GetWindowPlacement",
        "jmp_imp:GetWindowPlacement",
    ),
    // Decision 0123 wall 39: positioning several windows at once (runtime/ss_win.c).
    (
        "user32.dll",
        "BeginDeferWindowPos",
        "ss_imp_BeginDeferWindowPos",
        "jmp_imp:BeginDeferWindowPos",
    ),
    (
        "user32.dll",
        "DeferWindowPos",
        "ss_imp_DeferWindowPos",
        "jmp_imp:DeferWindowPos",
    ),
    (
        "user32.dll",
        "EndDeferWindowPos",
        "ss_imp_EndDeferWindowPos",
        "jmp_imp:EndDeferWindowPos",
    ),
    // Decision 0123 wall 44: RedrawWindow (runtime/ss_win.c, state and WM_PAINT/WM_ERASEBKGND only).
    (
        "user32.dll",
        "RedrawWindow",
        "ss_imp_RedrawWindow",
        "jmp_imp:RedrawWindow",
    ),
    // Decision 0123 wall 49: PtInRegion (runtime/ss_gdi.c; the region objects: CreateRectRgn ... CombineRgn are rows of decision 0111 that now answer).
    ("gdi32.dll", "PtInRegion", "ss_imp_PtInRegion", "jmp_imp:PtInRegion"),
    // Decision 0125 (PROVISIONAL): the DCs of a window, state only (runtime/ss_gdc.c): GetWindowDC and GetDCEx (GetDC and ReleaseDC are older rows and now take a window). Appended at the end: no pseudo-VA moves (decision 0015).
    ("user32.dll", "GetWindowDC", "ss_imp_GetWindowDC", "jmp_imp:GetWindowDC"),
    ("user32.dll", "GetDCEx", "ss_imp_GetDCEx", "jmp_imp:GetDCEx"),
    // Decision 0126 (PROVISIONAL): the pixel model (runtime/ss_raster.c, ss_gdi.c). gdi32!CreatePen is the one new row: FLEngine imports it (a pen made by CreatePen is selected into a DC that LineTo, Rectangle and
    // the other drawing calls then use); every other drawing call of the chain has a row from decisions 0108, 0111 or 0113 whose body now draws. Appended at the end: no pseudo-VA moves (decision 0015).
    ("gdi32.dll", "CreatePen", "ss_imp_CreatePen", "jmp_imp:CreatePen"),
    // Decision 0126 wall 61: the key state (runtime/ss_win.c): no input exists, every key is up.
    ("user32.dll", "GetKeyState", "ss_imp_GetKeyState", "jmp_imp:GetKeyState"),
    (
        "user32.dll",
        "GetAsyncKeyState",
        "ss_imp_GetAsyncKeyState",
        "jmp_imp:GetAsyncKeyState",
    ),
    // Decision 0126 wall 63: CheckMenuItem and EnableMenuItem of a menu that does not exist (runtime/ss_win.c).
    (
        "user32.dll",
        "CheckMenuItem",
        "ss_imp_CheckMenuItem",
        "jmp_imp:CheckMenuItem",
    ),
    (
        "user32.dll",
        "EnableMenuItem",
        "ss_imp_EnableMenuItem",
        "jmp_imp:EnableMenuItem",
    ),
    // Decision 0126 wall 64: LockWindowUpdate (runtime/ss_win.c).
    (
        "user32.dll",
        "LockWindowUpdate",
        "ss_imp_LockWindowUpdate",
        "jmp_imp:LockWindowUpdate",
    ),
    // Decision 0126 wall 66: WaitForMultipleObjectsEx (runtime/ss_thread.c): no APC can be queued, so it is WaitForMultipleObjects.
    (
        "kernel32.dll",
        "WaitForMultipleObjectsEx",
        "ss_imp_WaitForMultipleObjectsEx",
        "jmp_imp:WaitForMultipleObjectsEx",
    ),
    // Decision 0126 wall 74: GetPhysicalCursorPos (runtime/ss_win.c), a GetProcAddress target of the guest.
    (
        "user32.dll",
        "GetPhysicalCursorPos",
        "ss_imp_GetPhysicalCursorPos",
        "jmp_imp:GetPhysicalCursorPos",
    ),
    (
        "user32.dll",
        "SetPhysicalCursorPos",
        "ss_imp_SetPhysicalCursorPos",
        "jmp_imp:SetPhysicalCursorPos",
    ),
    (
        "user32.dll",
        "SetCursorPos",
        "ss_imp_SetCursorPos",
        "jmp_imp:SetCursorPos",
    ),
    // Decision 0126 wall 75: FormatMessageW for the system messages (runtime/ss_imports.c).
    (
        "kernel32.dll",
        "FormatMessageW",
        "ss_imp_FormatMessageW",
        "jmp_imp:FormatMessageW",
    ),
    // Decision 0126 wall 77: GetCursorInfo (runtime/ss_win.c).
    (
        "user32.dll",
        "GetCursorInfo",
        "ss_imp_GetCursorInfo",
        "jmp_imp:GetCursorInfo",
    ),
    // Decision 0126 wall 79 (PM's decision, S-ds-none): the virtual machine has no DirectSound device: DirectSoundEnumerateA calls nothing and returns DS_OK (runtime/ss_dsound.c). Not an audio implementation.
    (
        "dsound.dll",
        "DirectSoundEnumerateA",
        "ss_imp_DirectSoundEnumerateA",
        "jmp_imp:DirectSoundEnumerateA",
    ),
    // Decision 0126 wall 82: the singly linked list calls QuickFontCache uses (runtime/ss_sys.c; the state is kept outside the SLIST_HEADER).
    (
        "kernel32.dll",
        "InterlockedPushEntrySList",
        "ss_imp_InterlockedPushEntrySList",
        "jmp_imp:InterlockedPushEntrySList",
    ),
    (
        "kernel32.dll",
        "InterlockedPopEntrySList",
        "ss_imp_InterlockedPopEntrySList",
        "jmp_imp:InterlockedPopEntrySList",
    ),
    // Decision 0126 wall 84: AdjustWindowRectEx (runtime/ss_win.c; the non-client area of the model's windows is 0, so the rectangle is returned as it is).
    (
        "user32.dll",
        "AdjustWindowRectEx",
        "ss_imp_AdjustWindowRectEx",
        "jmp_imp:AdjustWindowRectEx",
    ),
    // Decision 0126 wall 85 (S-inet-offline): the virtual machine has no Internet connection: InternetGetConnectedState returns FALSE with no flag (runtime/ss_wininet.c). Not a network model.
    (
        "wininet.dll",
        "InternetGetConnectedState",
        "ss_imp_InternetGetConnectedState",
        "jmp_imp:InternetGetConnectedState",
    ),
    // Decision 0126 walls 87 to 89 (runtime/ss_ole.c, ss_vfs.c): ILCreateFromPathW (ITEMIDLIST of a path of the virtual file system), SHChangeNotifyRegister and SHChangeNotifyDeregister (a registration that never delivers).
    (
        "shell32.dll",
        "ILCreateFromPathW",
        "ss_imp_ILCreateFromPathW",
        "jmp_imp:ILCreateFromPathW",
    ),
    (
        "shell32.dll",
        "SHChangeNotifyRegister",
        "ss_imp_SHChangeNotifyRegister",
        "jmp_imp:SHChangeNotifyRegister",
    ),
    (
        "shell32.dll",
        "SHChangeNotifyDeregister",
        "ss_imp_SHChangeNotifyDeregister",
        "jmp_imp:SHChangeNotifyDeregister",
    ),
    // Decision 0126 wall 90 (runtime/ss_ole.c): RegisterDragDrop and RevokeDragDrop of a window of the window table (AddRef / Release called in the guest).
    (
        "ole32.dll",
        "RegisterDragDrop",
        "ss_imp_RegisterDragDrop",
        "jmp_imp:RegisterDragDrop",
    ),
    (
        "ole32.dll",
        "RevokeDragDrop",
        "ss_imp_RevokeDragDrop",
        "jmp_imp:RevokeDragDrop",
    ),
    // Decision 0126 wall 93: GetUpdateRgn (runtime/ss_win.c; the update region is one rectangle, copied into a region of ss_gdi.c).
    (
        "user32.dll",
        "GetUpdateRgn",
        "ss_imp_GetUpdateRgn",
        "jmp_imp:GetUpdateRgn",
    ),
    // Decision 0126 wall 96: ValidateRgn (runtime/ss_win.c).
    ("user32.dll", "ValidateRgn", "ss_imp_ValidateRgn", "jmp_imp:ValidateRgn"),
    // Decision 0126 wall 98: the RECT helpers InflateRect, EqualRect, PtInRect and SubtractRect (runtime/ss_user_nowin.c).
    ("user32.dll", "InflateRect", "ss_imp_InflateRect", "jmp_imp:InflateRect"),
    ("user32.dll", "EqualRect", "ss_imp_EqualRect", "jmp_imp:EqualRect"),
    ("user32.dll", "PtInRect", "ss_imp_PtInRect", "jmp_imp:PtInRect"),
    (
        "user32.dll",
        "SubtractRect",
        "ss_imp_SubtractRect",
        "jmp_imp:SubtractRect",
    ),
    // Decision 0126 wall 100: MonitorFromWindow (runtime/ss_win.c), MonitorFromPoint and MonitorFromRect (runtime/ss_monitor.c): one monitor, (0, 0, 1920, 1080).
    (
        "user32.dll",
        "MonitorFromWindow",
        "ss_imp_MonitorFromWindow",
        "jmp_imp:MonitorFromWindow",
    ),
    (
        "user32.dll",
        "MonitorFromPoint",
        "ss_imp_MonitorFromPoint",
        "jmp_imp:MonitorFromPoint",
    ),
    (
        "user32.dll",
        "MonitorFromRect",
        "ss_imp_MonitorFromRect",
        "jmp_imp:MonitorFromRect",
    ),
    // Decision 0126 wall 101: SetWindowsHookExW (WH_MOUSE / WH_KEYBOARD for a thread of the process: recorded, never called) and UnhookWindowsHookEx (runtime/ss_win.c).
    (
        "user32.dll",
        "SetWindowsHookExW",
        "ss_imp_SetWindowsHookExW",
        "jmp_imp:SetWindowsHookExW",
    ),
    (
        "user32.dll",
        "UnhookWindowsHookEx",
        "ss_imp_UnhookWindowsHookEx",
        "jmp_imp:UnhookWindowsHookEx",
    ),
    // Decision 0129 wall 9: GetLastActivePopup (runtime/ss_win.c; S-lastactivepopup).
    (
        "user32.dll",
        "GetLastActivePopup",
        "ss_imp_GetLastActivePopup",
        "jmp_imp:GetLastActivePopup",
    ),
    // Decision 0129 wall 10: GetThreadPriority (runtime/ss_proc.c): the value SetThreadPriority kept.
    (
        "kernel32.dll",
        "GetThreadPriority",
        "ss_imp_GetThreadPriority",
        "jmp_imp:GetThreadPriority",
    ),
    // Decision 0129 wall 12: GetGuiResources (runtime/ss_win.c): GDI objects = the live objects of the virtual GDI table, USER objects = the live windows (S-guires-count).
    (
        "user32.dll",
        "GetGuiResources",
        "ss_imp_GetGuiResources",
        "jmp_imp:GetGuiResources",
    ),
    // Decision 0129 wall 14: CoCreateInstance (runtime/ss_ole.c): a CLSID that the virtual registry does not hold is REGDB_E_CLASSNOTREG with *ppv = NULL (S-com-registry-empty).
    (
        "ole32.dll",
        "CoCreateInstance",
        "ss_imp_CoCreateInstance",
        "jmp_imp:CoCreateInstance",
    ),
    // Decision 0132 wall 19: CreatePatternBrush (runtime/ss_gdi.c): the 8-by-8 monochrome pattern of the guest; a fill with it stops by name (S-patternbrush).
    (
        "gdi32.dll",
        "CreatePatternBrush",
        "ss_imp_CreatePatternBrush",
        "jmp_imp:CreatePatternBrush",
    ),
    // Decision 0132 wall 20: ShowScrollBar (runtime/ss_win.c): state only (S-showscrollbar-state).
    (
        "user32.dll",
        "ShowScrollBar",
        "ss_imp_ShowScrollBar",
        "jmp_imp:ShowScrollBar",
    ),
    // Decision 0132 wall 22: GetTempFileNameW (runtime/ss_vfs.c): a nonzero uUnique forms the name <path>\<pre><uuuu>.TMP (S-gettempfilename-name).
    (
        "kernel32.dll",
        "GetTempFileNameW",
        "ss_imp_GetTempFileNameW",
        "jmp_imp:GetTempFileNameW",
    ),
    // Decision 0132 wall 23: an offline WinINet session (runtime/ss_wininet.c; S-inet-open-offline, S-inet-open-url-fails): the open of a URL fails, the rest is bookkeeping.
    (
        "wininet.dll",
        "InternetOpenW",
        "ss_imp_InternetOpenW",
        "jmp_imp:InternetOpenW",
    ),
    (
        "wininet.dll",
        "InternetSetOptionW",
        "ss_imp_InternetSetOptionW",
        "jmp_imp:InternetSetOptionW",
    ),
    (
        "wininet.dll",
        "InternetOpenUrlW",
        "ss_imp_InternetOpenUrlW",
        "jmp_imp:InternetOpenUrlW",
    ),
    (
        "wininet.dll",
        "InternetCloseHandle",
        "ss_imp_InternetCloseHandle",
        "jmp_imp:InternetCloseHandle",
    ),
    // Decision 0136 (PROVISIONAL): the input round trip (runtime/ss_input.c, ss_comctl.c). comctl32!_TrackMouseEvent is the wall of decision 0128 (WM_MOUSEMOVE); the others are the user32 input state
    // the VCL reads while it handles a mouse or key message. Appended at the end: no pseudo-VA moves (decision 0015).
    (
        "comctl32.dll",
        "_TrackMouseEvent",
        "ss_imp__TrackMouseEvent",
        "jmp_imp:_TrackMouseEvent",
    ),
    (
        "user32.dll",
        "GetMessageTime",
        "ss_imp_GetMessageTime",
        "jmp_imp:GetMessageTime",
    ),
    (
        "user32.dll",
        "GetMessagePos",
        "ss_imp_GetMessagePos",
        "jmp_imp:GetMessagePos",
    ),
    (
        "user32.dll",
        "GetMessageExtraInfo",
        "ss_imp_GetMessageExtraInfo",
        "jmp_imp:GetMessageExtraInfo",
    ),
    (
        "user32.dll",
        "GetDoubleClickTime",
        "ss_imp_GetDoubleClickTime",
        "jmp_imp:GetDoubleClickTime",
    ),
    (
        "user32.dll",
        "GetKeyboardState",
        "ss_imp_GetKeyboardState",
        "jmp_imp:GetKeyboardState",
    ),
    (
        "user32.dll",
        "MapVirtualKeyW",
        "ss_imp_MapVirtualKeyW",
        "jmp_imp:MapVirtualKeyW",
    ),
    ("user32.dll", "MessageBeep", "ss_imp_MessageBeep", "jmp_imp:MessageBeep"),
    // Decision 0136 wall 8 (runtime/ss_token.c): the guest's elevation check after the Welcome wizard closes: GetCurrentProcess, OpenProcessToken(TOKEN_QUERY), GetTokenInformation(TokenElevation), CloseHandle (S-token-not-elevated).
    (
        "advapi32.dll",
        "OpenProcessToken",
        "ss_imp_OpenProcessToken",
        "jmp_imp:OpenProcessToken",
    ),
    (
        "advapi32.dll",
        "GetTokenInformation",
        "ss_imp_GetTokenInformation",
        "jmp_imp:GetTokenInformation",
    ),
    // Decision 0139 (audio lane S0-S2, PROVISIONAL): the DirectSound entry points other than DirectSoundEnumerateA (runtime/ss_dsound.c). FLEngine imports DirectSoundCreate only; Create8 and
    // EnumerateW are the other entry points of the same dsound.dll that a GetProcAddress could return. The COM methods of the objects they return are NOT rows: their slots are pseudo-VAs of
    // ss_dsound.c that ss_win_try_thunk hands to ss_com_try_slot (S-com-slot-range).
    (
        "dsound.dll",
        "DirectSoundCreate",
        "ss_imp_DirectSoundCreate",
        "jmp_imp:DirectSoundCreate",
    ),
    (
        "dsound.dll",
        "DirectSoundCreate8",
        "ss_imp_DirectSoundCreate8",
        "jmp_imp:DirectSoundCreate8",
    ),
    (
        "dsound.dll",
        "DirectSoundEnumerateW",
        "ss_imp_DirectSoundEnumerateW",
        "jmp_imp:DirectSoundEnumerateW",
    ),
    // Decision 0140 (layered windows; runtime/ss_layered.c): the guest takes UpdateLayeredWindow (unit init at 0x81c8a0), UpdateLayeredWindowIndirect (0x65ccba) and SetLayeredWindowAttributes (0x86cabb) with GetProcAddress
    // (no IAT slot), and calls the first two from f_71e570 (TLightweightLayeredControl). GetLayeredWindowAttributes is not asked for by the guest; it completes the family (the page ties it to SetLayeredWindowAttributes).
    (
        "user32.dll",
        "UpdateLayeredWindow",
        "ss_imp_UpdateLayeredWindow",
        "jmp_imp:UpdateLayeredWindow",
    ),
    (
        "user32.dll",
        "UpdateLayeredWindowIndirect",
        "ss_imp_UpdateLayeredWindowIndirect",
        "jmp_imp:UpdateLayeredWindowIndirect",
    ),
    (
        "user32.dll",
        "SetLayeredWindowAttributes",
        "ss_imp_SetLayeredWindowAttributes",
        "jmp_imp:SetLayeredWindowAttributes",
    ),
    (
        "user32.dll",
        "GetLayeredWindowAttributes",
        "ss_imp_GetLayeredWindowAttributes",
        "jmp_imp:GetLayeredWindowAttributes",
    ),
    // Decision 0144 (G8, PROVISIONAL; runtime/ss_appfile.c): the walls of opening a project. Wall 1: shell32!SHAddToRecentDocs (f_11d9340 after the project is read; S-g8a-recentdocs).
    (
        "shell32.dll",
        "SHAddToRecentDocs",
        "ss_imp_SHAddToRecentDocs",
        "jmp_imp:SHAddToRecentDocs",
    ),
    // Wall 3 (Sampler.flp): shcore!GetDpiForMonitor, delay-loaded by the engine after MonitorFromWindow (f_85dfcd); without the row the delay-load helper raised 0xC06D007F (S-g8a-dpi).
    (
        "shcore.dll",
        "GetDpiForMonitor",
        "ss_imp_GetDpiForMonitor",
        "jmp_imp:GetDpiForMonitor",
    ),
    // Decision 0147 (provisional): user32!PostThreadMessageW (runtime/ss_win.c): the queue of the guest thread with that id; WM_QUIT is the kept WM_QUIT of PostQuitMessage. Appended after the rows of decision 0144.
    (
        "user32.dll",
        "PostThreadMessageW",
        "ss_imp_PostThreadMessageW",
        "jmp_imp:PostThreadMessageW",
    ),
    // Decision 0267 (alpha10b; appended: decision 0015, append only): user32!SetWindowPlacement, the show state and the restored rectangle set (runtime/ss_win.c); FL calls it for its main form and one more window when they are created (SW_HIDE and the rectangle) once GetWindowPlacement answers.
    (
        "user32.dll",
        "SetWindowPlacement",
        "ss_imp_SetWindowPlacement",
        "jmp_imp:SetWindowPlacement",
    ),
    // Decision 0372 (R5-3h; appended: decision 0015, append only): ole32!CoInitializeEx, reached by GetProcAddress (runtime/ss_ole.c; only dwCoInit 2 is answered).
    (
        "ole32.dll",
        "CoInitializeEx",
        "ss_imp_CoInitializeEx",
        "jmp_imp:CoInitializeEx",
    ),
    // Issue #1355 (provisional; appended: decision 0015, append only): the WebView2 loader's exports, reached by GetProcAddress from the virtual module webview2loader.dll (N = 42, runtime/ss_modules.c); runtime/ss_webview2.c.
    (
        "webview2loader.dll",
        "CreateCoreWebView2EnvironmentWithOptions",
        "ss_imp_CreateCoreWebView2EnvironmentWithOptions",
        "jmp_imp:CreateCoreWebView2EnvironmentWithOptions",
    ),
    (
        "webview2loader.dll",
        "CreateCoreWebView2Environment",
        "ss_imp_CreateCoreWebView2Environment",
        "jmp_imp:CreateCoreWebView2Environment",
    ),
    (
        "webview2loader.dll",
        "GetAvailableCoreWebView2BrowserVersionString",
        "ss_imp_GetAvailableCoreWebView2BrowserVersionString",
        "jmp_imp:GetAvailableCoreWebView2BrowserVersionString",
    ),
    (
        "webview2loader.dll",
        "CompareBrowserVersions",
        "ss_imp_CompareBrowserVersions",
        "jmp_imp:CompareBrowserVersions",
    ),
    // Issue #1391 (provisional; appended: decision 0015, append only): kernel32!K32GetProcessMemoryInfo, reached by GetProcAddress (FL's top bar Memory Usage; the call was measured as NULL and 127 before, runtime/ss_sysinfo.c).
    (
        "kernel32.dll",
        "K32GetProcessMemoryInfo",
        "ss_imp_K32GetProcessMemoryInfo",
        "jmp_imp:K32GetProcessMemoryInfo",
    ),
    // Issue #1382 (appended: decision 0015, append only): kernel32!CompareStringOrdinal (runtime/ss_locale.c), reached by GetProcAddress (no IAT slot). The Theme page's style code (f_44b7e0) asks for it;
    // without the row the answer was 0 and the guest called 0 when a theme was chosen (f_44b9b0).
    (
        "kernel32.dll",
        "CompareStringOrdinal",
        "ss_imp_CompareStringOrdinal",
        "jmp_imp:CompareStringOrdinal",
    ),
    // Issue #1370 (provisional; appended: decision 0015, append only): imm32.dll is virtual module N = 43 (runtime/ss_modules.c). FLEngine delay-loads these seven IME
    // functions; runtime/ss_win.c answers them as a Windows with no IME does.
    (
        "imm32.dll",
        "ImmGetContext",
        "ss_imp_ImmGetContext",
        "jmp_imp:ImmGetContext",
    ),
    (
        "imm32.dll",
        "ImmReleaseContext",
        "ss_imp_ImmReleaseContext",
        "jmp_imp:ImmReleaseContext",
    ),
    (
        "imm32.dll",
        "ImmAssociateContextEx",
        "ss_imp_ImmAssociateContextEx",
        "jmp_imp:ImmAssociateContextEx",
    ),
    ("imm32.dll", "ImmIsIME", "ss_imp_ImmIsIME", "jmp_imp:ImmIsIME"),
    (
        "imm32.dll",
        "ImmGetConversionStatus",
        "ss_imp_ImmGetConversionStatus",
        "jmp_imp:ImmGetConversionStatus",
    ),
    (
        "imm32.dll",
        "ImmSetConversionStatus",
        "ss_imp_ImmSetConversionStatus",
        "jmp_imp:ImmSetConversionStatus",
    ),
    (
        "imm32.dll",
        "ImmSetOpenStatus",
        "ss_imp_ImmSetOpenStatus",
        "jmp_imp:ImmSetOpenStatus",
    ),
    // Issue #1538 (appended: decision 0015, append only; the second wave). Answered by the runtime, no window or host file:
    // TryEnterCriticalSection (runtime/ss_sys.c), GetUserDefaultLangID (ss_wall_dec1.c), lstrcpyA, lstrcatW, lstrcpynW (ss_glob.c), CreateMutexW and
    // ReleaseMutex (ss_event.c), OpenFileMappingW (ss_vmap.c: every name is not found), GetClassLongPtrW (ss_win.c: GCLP_HICON only), joyGetNumDevs
    // (ss_winmm.c: 0 devices), StringFromGUID2 (ss_ole.c), memset of the two CRT DLLs that the plugins import (ss_env.c).
    (
        "kernel32.dll",
        "TryEnterCriticalSection",
        "ss_imp_TryEnterCriticalSection",
        "jmp_imp:TryEnterCriticalSection",
    ),
    (
        "kernel32.dll",
        "GetUserDefaultLangID",
        "ss_imp_GetUserDefaultLangID",
        "jmp_imp:GetUserDefaultLangID",
    ),
    ("kernel32.dll", "lstrcpyA", "ss_imp_lstrcpyA", "jmp_imp:lstrcpyA"),
    ("kernel32.dll", "lstrcatW", "ss_imp_lstrcatW", "jmp_imp:lstrcatW"),
    ("kernel32.dll", "lstrcpynW", "ss_imp_lstrcpynW", "jmp_imp:lstrcpynW"),
    (
        "kernel32.dll",
        "CreateMutexW",
        "ss_imp_CreateMutexW",
        "jmp_imp:CreateMutexW",
    ),
    (
        "kernel32.dll",
        "ReleaseMutex",
        "ss_imp_ReleaseMutex",
        "jmp_imp:ReleaseMutex",
    ),
    (
        "kernel32.dll",
        "OpenFileMappingW",
        "ss_imp_OpenFileMappingW",
        "jmp_imp:OpenFileMappingW",
    ),
    (
        "user32.dll",
        "GetClassLongPtrW",
        "ss_imp_GetClassLongPtrW",
        "jmp_imp:GetClassLongPtrW",
    ),
    (
        "winmm.dll",
        "joyGetNumDevs",
        "ss_imp_joyGetNumDevs",
        "jmp_imp:joyGetNumDevs",
    ),
    (
        "ole32.dll",
        "StringFromGUID2",
        "ss_imp_StringFromGUID2",
        "jmp_imp:StringFromGUID2",
    ),
    ("vcruntime140.dll", "memset", "ss_imp_memset", "jmp_imp:memset"),
    (
        "api-ms-win-crt-string-l1-1-0.dll",
        "memset",
        "ss_imp_memset",
        "jmp_imp:memset",
    ),
    (
        "user32.dll",
        "IsDialogMessageA",
        "ss_imp_IsDialogMessageA",
        "jmp_imp:IsDialogMessageA",
    ),
    (
        "user32.dll",
        "IsDialogMessageW",
        "ss_imp_IsDialogMessageW",
        "jmp_imp:IsDialogMessageW",
    ),
    // Issue #1820: msimg32.dll (virtual module N = 46, ss_modules.c) answers AlphaBlend (ss_gdi.c). Appended last (decision 0015: no pseudo-VA moves).
    ("msimg32.dll", "AlphaBlend", "ss_imp_AlphaBlend", "jmp_imp:AlphaBlend"),
    // Issue #2635 (runtime/ss_d3d.c, on the phase 1 rows of Issue #2535): the Direct3D 11 and DXGI creation calls return S_OK with stand-in COM objects whose other methods answer E_NOTIMPL. Drawing (phase 2) is not wired.
    (
        "d3d11.dll",
        "D3D11CreateDevice",
        "ss_imp_D3D11CreateDevice",
        "jmp_imp:D3D11CreateDevice",
    ),
    (
        "d3d11.dll",
        "D3D11CreateDeviceAndSwapChain",
        "ss_imp_D3D11CreateDeviceAndSwapChain",
        "jmp_imp:D3D11CreateDeviceAndSwapChain",
    ),
    (
        "dxgi.dll",
        "CreateDXGIFactory",
        "ss_imp_CreateDXGIFactory",
        "jmp_imp:CreateDXGIFactory",
    ),
    (
        "dxgi.dll",
        "CreateDXGIFactory1",
        "ss_imp_CreateDXGIFactory1",
        "jmp_imp:CreateDXGIFactory1",
    ),
    (
        "dxgi.dll",
        "CreateDXGIFactory2",
        "ss_imp_CreateDXGIFactory2",
        "jmp_imp:CreateDXGIFactory2",
    ),
    // Issue #2543 (phase 1, runtime/ss_mscoree.c): the .NET runtime host answers a failed managed DLL entry (_CorDllMain returns FALSE, so the load fails) and stops the run on an exit request (CorExitProcess). No CLR is started (PIN-12).
    (
        "mscoree.dll",
        "_CorDllMain",
        "ss_imp__CorDllMain",
        "jmp_imp:_CorDllMain",
    ),
    (
        "mscoree.dll",
        "CorExitProcess",
        "ss_imp_CorExitProcess",
        "jmp_imp:CorExitProcess",
    ),
    // Issue #2756: CRT fd and FILE operations over ss_vfs_crt_*. The four formatting
    // operations are shipping seed rows; each (DLL, API) pair is registered exactly once.
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "__acrt_iob_func",
        "ss_imp___acrt_iob_func",
        "jmp_imp:__acrt_iob_func",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "_fileno",
        "ss_imp__fileno",
        "jmp_imp:_fileno",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "_wfopen",
        "ss_imp__wfopen",
        "jmp_imp:_wfopen",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "_open",
        "ss_imp__open",
        "jmp_imp:_open",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "_wopen",
        "ss_imp__wopen",
        "jmp_imp:_wopen",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "_close",
        "ss_imp__close",
        "jmp_imp:_close",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "_read",
        "ss_imp__read",
        "jmp_imp:_read",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "_write",
        "ss_imp__write",
        "jmp_imp:_write",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "_lseek",
        "ss_imp__lseek",
        "jmp_imp:_lseek",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "_lseeki64",
        "ss_imp__lseeki64",
        "jmp_imp:_lseeki64",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "_commit",
        "ss_imp__commit",
        "jmp_imp:_commit",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "_isatty",
        "ss_imp__isatty",
        "jmp_imp:_isatty",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "_setmode",
        "ss_imp__setmode",
        "jmp_imp:_setmode",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "fclose",
        "ss_imp_fclose",
        "jmp_imp:fclose",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "fflush",
        "ss_imp_fflush",
        "jmp_imp:fflush",
    ),
    ("api-ms-win-crt-stdio-l1-1-0.dll", "feof", "ss_imp_feof", "jmp_imp:feof"),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "ferror",
        "ss_imp_ferror",
        "jmp_imp:ferror",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "clearerr",
        "ss_imp_clearerr",
        "jmp_imp:clearerr",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "fread",
        "ss_imp_fread",
        "jmp_imp:fread",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "fwrite",
        "ss_imp_fwrite",
        "jmp_imp:fwrite",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "fputs",
        "ss_imp_fputs",
        "jmp_imp:fputs",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "fputc",
        "ss_imp_fputc",
        "jmp_imp:fputc",
    ),
    ("api-ms-win-crt-stdio-l1-1-0.dll", "puts", "ss_imp_puts", "jmp_imp:puts"),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "fgets",
        "ss_imp_fgets",
        "jmp_imp:fgets",
    ),
    ("api-ms-win-crt-stdio-l1-1-0.dll", "getc", "ss_imp_getc", "jmp_imp:getc"),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "rewind",
        "ss_imp_rewind",
        "jmp_imp:rewind",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "ftell",
        "ss_imp_ftell",
        "jmp_imp:ftell",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "setvbuf",
        "ss_imp_setvbuf",
        "jmp_imp:setvbuf",
    ),
    // Issue #2756 (runtime/ss_ucrt_stdio.c): the two filesystem-l1 imports of python312.dll (the PE import table names them so).
    (
        "api-ms-win-crt-filesystem-l1-1-0.dll",
        "_umask",
        "ss_imp__umask",
        "jmp_imp:_umask",
    ),
    (
        "api-ms-win-crt-filesystem-l1-1-0.dll",
        "_wstat64i32",
        "ss_imp__wstat64i32",
        "jmp_imp:_wstat64i32",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "_chsize_s",
        "ss_imp__chsize_s",
        "jmp_imp:_chsize_s",
    ),
    ("api-ms-win-crt-stdio-l1-1-0.dll", "_dup", "ss_imp__dup", "jmp_imp:_dup"),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "_dup2",
        "ss_imp__dup2",
        "jmp_imp:_dup2",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "_get_osfhandle",
        "ss_imp__get_osfhandle",
        "jmp_imp:_get_osfhandle",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "_locking",
        "ss_imp__locking",
        "jmp_imp:_locking",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "_open_osfhandle",
        "ss_imp__open_osfhandle",
        "jmp_imp:_open_osfhandle",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "ungetc",
        "ss_imp_ungetc",
        "jmp_imp:ungetc",
    ),
    (
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "_kbhit",
        "ss_imp__kbhit",
        "jmp_imp:_kbhit",
    ),
    // Issue #2914 (Vital, runtime/ss_wall_vital.c): the 38 Win32 walls that no row answered before (the other 10 of the issue are seed rows of Issue #2889, ship6-imports.txt). Each answer is the one of its Microsoft Learn page (named in the comment of the wall).
    (
        "advapi32.dll",
        "RegEnumKeyW",
        "ss_imp_RegEnumKeyW",
        "jmp_imp:RegEnumKeyW",
    ),
    (
        "advapi32.dll",
        "RegOpenKeyW",
        "ss_imp_RegOpenKeyW",
        "jmp_imp:RegOpenKeyW",
    ),
    (
        "gdi32.dll",
        "DescribePixelFormat",
        "ss_imp_DescribePixelFormat",
        "jmp_imp:DescribePixelFormat",
    ),
    (
        "gdi32.dll",
        "GetGlyphIndicesW",
        "ss_imp_GetGlyphIndicesW",
        "jmp_imp:GetGlyphIndicesW",
    ),
    (
        "gdi32.dll",
        "GetGlyphOutlineW",
        "ss_imp_GetGlyphOutlineW",
        "jmp_imp:GetGlyphOutlineW",
    ),
    (
        "gdi32.dll",
        "GetKerningPairsW",
        "ss_imp_GetKerningPairsW",
        "jmp_imp:GetKerningPairsW",
    ),
    (
        "gdi32.dll",
        "GetOutlineTextMetricsW",
        "ss_imp_GetOutlineTextMetricsW",
        "jmp_imp:GetOutlineTextMetricsW",
    ),
    (
        "gdi32.dll",
        "RemoveFontMemResourceEx",
        "ss_imp_RemoveFontMemResourceEx",
        "jmp_imp:RemoveFontMemResourceEx",
    ),
    (
        "gdi32.dll",
        "SetMapperFlags",
        "ss_imp_SetMapperFlags",
        "jmp_imp:SetMapperFlags",
    ),
    (
        "imm32.dll",
        "ImmGetCompositionStringW",
        "ss_imp_ImmGetCompositionStringW",
        "jmp_imp:ImmGetCompositionStringW",
    ),
    (
        "imm32.dll",
        "ImmNotifyIME",
        "ss_imp_ImmNotifyIME",
        "jmp_imp:ImmNotifyIME",
    ),
    (
        "imm32.dll",
        "ImmSetCandidateWindow",
        "ss_imp_ImmSetCandidateWindow",
        "jmp_imp:ImmSetCandidateWindow",
    ),
    ("kernel32.dll", "CancelIo", "ss_imp_CancelIo", "jmp_imp:CancelIo"),
    (
        "kernel32.dll",
        "ConnectNamedPipe",
        "ss_imp_ConnectNamedPipe",
        "jmp_imp:ConnectNamedPipe",
    ),
    ("kernel32.dll", "CreatePipe", "ss_imp_CreatePipe", "jmp_imp:CreatePipe"),
    (
        "kernel32.dll",
        "DeviceIoControl",
        "ss_imp_DeviceIoControl",
        "jmp_imp:DeviceIoControl",
    ),
    (
        "kernel32.dll",
        "DisconnectNamedPipe",
        "ss_imp_DisconnectNamedPipe",
        "jmp_imp:DisconnectNamedPipe",
    ),
    (
        "kernel32.dll",
        "GetOverlappedResult",
        "ss_imp_GetOverlappedResult",
        "jmp_imp:GetOverlappedResult",
    ),
    (
        "kernel32.dll",
        "GetPriorityClass",
        "ss_imp_GetPriorityClass",
        "jmp_imp:GetPriorityClass",
    ),
    (
        "kernel32.dll",
        "K32EnumProcessModules",
        "ss_imp_K32EnumProcessModules",
        "jmp_imp:K32EnumProcessModules",
    ),
    (
        "kernel32.dll",
        "K32GetModuleBaseNameA",
        "ss_imp_K32GetModuleBaseNameA",
        "jmp_imp:K32GetModuleBaseNameA",
    ),
    (
        "kernel32.dll",
        "PeekNamedPipe",
        "ss_imp_PeekNamedPipe",
        "jmp_imp:PeekNamedPipe",
    ),
    (
        "kernel32.dll",
        "ReplaceFileW",
        "ss_imp_ReplaceFileW",
        "jmp_imp:ReplaceFileW",
    ),
    (
        "kernel32.dll",
        "SetHandleInformation",
        "ss_imp_SetHandleInformation",
        "jmp_imp:SetHandleInformation",
    ),
    (
        "ole32.dll",
        "CoCreateGuid",
        "ss_imp_CoCreateGuid",
        "jmp_imp:CoCreateGuid",
    ),
    (
        "ole32.dll",
        "PropVariantClear",
        "ss_imp_PropVariantClear",
        "jmp_imp:PropVariantClear",
    ),
    (
        "shell32.dll",
        "CommandLineToArgvW",
        "ss_imp_CommandLineToArgvW",
        "jmp_imp:CommandLineToArgvW",
    ),
    (
        "shell32.dll",
        "ExtractAssociatedIconW",
        "ss_imp_ExtractAssociatedIconW",
        "jmp_imp:ExtractAssociatedIconW",
    ),
    (
        "shell32.dll",
        "SHCreateShellItem",
        "ss_imp_SHCreateShellItem",
        "jmp_imp:SHCreateShellItem",
    ),
    (
        "shell32.dll",
        "SHGetSpecialFolderPathW",
        "ss_imp_SHGetSpecialFolderPathW",
        "jmp_imp:SHGetSpecialFolderPathW",
    ),
    (
        "shell32.dll",
        "SHParseDisplayName",
        "ss_imp_SHParseDisplayName",
        "jmp_imp:SHParseDisplayName",
    ),
    (
        "shlwapi.dll",
        "PathStripToRootW",
        "ss_imp_PathStripToRootW",
        "jmp_imp:PathStripToRootW",
    ),
    (
        "user32.dll",
        "CreateWindowExA",
        "ss_imp_CreateWindowExA",
        "jmp_imp:CreateWindowExA",
    ),
    (
        "user32.dll",
        "GetWindowInfo",
        "ss_imp_GetWindowInfo",
        "jmp_imp:GetWindowInfo",
    ),
    (
        "user32.dll",
        "SendMessageTimeoutW",
        "ss_imp_SendMessageTimeoutW",
        "jmp_imp:SendMessageTimeoutW",
    ),
    (
        "wininet.dll",
        "InternetCrackUrlW",
        "ss_imp_InternetCrackUrlW",
        "jmp_imp:InternetCrackUrlW",
    ),
    (
        "winmm.dll",
        "midiInMessage",
        "ss_imp_midiInMessage",
        "jmp_imp:midiInMessage",
    ),
    (
        "winmm.dll",
        "midiOutMessage",
        "ss_imp_midiOutMessage",
        "jmp_imp:midiOutMessage",
    ),
    // Issue #2991: the four already wired imports keep their ship6-imports.txt rows.
    (
        "kernel32.dll",
        "FindResourceA",
        "ss_imp_FindResourceA",
        "jmp_imp:FindResourceA",
    ),
    (
        "kernel32.dll",
        "InitializeSRWLock",
        "ss_imp_InitializeSRWLock",
        "jmp_imp:InitializeSRWLock",
    ),
    (
        "user32.dll",
        "GetWindowTextLengthW",
        "ss_imp_GetWindowTextLengthW",
        "jmp_imp:GetWindowTextLengthW",
    ),
    (
        "ole32.dll",
        "GetHGlobalFromStream",
        "ss_imp_GetHGlobalFromStream",
        "jmp_imp:GetHGlobalFromStream",
    ),
    ("user32.dll", "SetMenuInfo", "ss_imp_SetMenuInfo", "jmp_imp:SetMenuInfo"),
    (
        "gdi32.dll",
        "AddFontResourceExW",
        "ss_imp_AddFontResourceExW",
        "jmp_imp:AddFontResourceExW",
    ),
    (
        "gdi32.dll",
        "RemoveFontResourceExW",
        "ss_imp_RemoveFontResourceExW",
        "jmp_imp:RemoveFontResourceExW",
    ),
];

/// First pseudo-VA handed out by GetProcAddress (docs/decisions/0015-virtual-modules.md). Row `k` of
/// `TABLE` has VA `RESP_VA_BASE + RESP_VA_STEP * (k + 1)`. The region is far above the image
/// (ImageBase 0x400000, SizeOfImage 0x18c0000) and above the module handles
/// (runtime/ss_modules.h: 0x7FF800000000 + 0x10000 * N), and it is appended after every function
/// entry, so `ss_dispatch_table` stays sorted by VA.
const RESP_VA_BASE: u64 = 0x7FF9_0000_0000;
const RESP_VA_STEP: u64 = 0x10;

/// True when the closure has an import that GetProcAddress can be asked about, that is, when
/// kernel32!GetProcAddress is reached through an IAT slot. Only then are `ss_resp_table` and the
/// pseudo-VA entries of `ss_dispatch_table` emitted (any other output is unchanged).
pub fn resp_wanted<'a>(mut imports: impl Iterator<Item = &'a str>) -> bool {
    imports.any(|n| lookup(n).is_some_and(|(f, _)| f == "ss_imp_GetProcAddress"))
}

/// Decision 0156 (PROVISIONAL): extra import rows given by `fe-lift lift ... --extra-imports FILE`, appended after the rows of `TABLE` (row `TABLE.len() + j`).
/// Without the option nothing below differs from the version without it: `extra()` is empty and every function reads `TABLE` only.
type ExtraRow = (String, String, &'static str, &'static str);
static EXTRA: std::sync::OnceLock<Vec<ExtraRow>> = std::sync::OnceLock::new();

/// The part of an extra-imports line before its comment. A `#` starts a comment when it begins the line or is followed by a space or the end of the line;
/// `#<n>` is the API of an ordinal import (`d2d1.dll #1 ss_imp_...`: the name ss-decode gives such an import is `d2d1.dll!#1`).
fn before_comment(raw: &str) -> &str {
    let cut = raw
        .char_indices()
        .find(|&(i, c)| c == '#' && (i == 0 || raw[i + 1..].chars().next().is_none_or(char::is_whitespace)))
        .map_or(raw.len(), |(i, _)| i);
    &raw[..cut]
}

/// Parses an extra-imports file without installing it: the rows as `(dll, API, runtime function)`, in file order.
/// One row per line, `<dll> <API> <runtime function>` (e.g. `kernel32.dll InitializeCriticalSectionEx ss_imp_InitializeCriticalSectionEx`),
/// `#` starts a comment (see before_comment). A row that is already in `TABLE` or repeated in the file is an error (it would change the meaning of an existing row).
pub fn parse_extra(text: &str) -> Result<Vec<(String, String, String)>, String> {
    let mut v: Vec<(String, String, String)> = Vec::new();
    for (n, raw) in text.lines().enumerate() {
        let line = before_comment(raw).trim();
        if line.is_empty() {
            continue;
        }
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() != 3 || !f[2].starts_with("ss_imp_") {
            return Err(format!("line {}: want `<dll> <API> ss_imp_<name>`", n + 1));
        }
        let dup = TABLE
            .iter()
            .any(|(d, a, _, _)| d.eq_ignore_ascii_case(f[0]) && *a == f[1])
            || v.iter().any(|(d, a, _)| d.eq_ignore_ascii_case(f[0]) && a == f[1]);
        if dup {
            return Err(format!("line {}: {}!{} already has a row", n + 1, f[0], f[1]));
        }
        v.push((f[0].to_string(), f[1].to_string(), f[2].to_string()));
    }
    Ok(v)
}

/// Parses an extra-imports file (see `parse_extra`) and installs its rows for the rest of the process.
pub fn set_extra(text: &str) -> Result<usize, String> {
    let v: Vec<ExtraRow> = parse_extra(text)?
        .into_iter()
        .map(|(d, a, f)| {
            let handler = format!("jmp_imp:{a}");
            (
                d,
                a,
                &*Box::leak(f.into_boxed_str()),
                &*Box::leak(handler.into_boxed_str()),
            )
        })
        .collect();
    let n = v.len();
    EXTRA.set(v).map_err(|_| "extra imports already set".to_string())?;
    Ok(n)
}

/// One row of the wiring table with owned strings (see `rows_with_extra`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row {
    pub dll: String,
    pub api: String,
    /// The runtime function, `ss_imp_<name>`.
    pub func: String,
    /// The handler name in `Stats::handled`, `jmp_imp:<API>`.
    pub handler: String,
}

/// The rows that `lookup` would search with `extra_text` installed: `TABLE` first, then the rows of the file in order.
/// Nothing is installed, so this can be called any number of times (the audit uses it; `set_extra` installs once per process).
pub fn rows_with_extra(extra_text: &str) -> Result<Vec<Row>, String> {
    let mut out: Vec<Row> = TABLE
        .iter()
        .map(|&(d, a, f, h)| Row {
            dll: d.to_string(),
            api: a.to_string(),
            func: f.to_string(),
            handler: h.to_string(),
        })
        .collect();
    for (d, a, f) in parse_extra(extra_text)? {
        let handler = format!("jmp_imp:{a}");
        out.push(Row {
            dll: d,
            api: a,
            func: f,
            handler,
        });
    }
    Ok(out)
}

/// The API Set families (lower-case prefixes) and the host DLL that each one is answered through (Issue #3040). lift/runtime/ss_apiset_schema.inc
/// (Wine 10.0) is the reference, but the host here is the one the rows of `TABLE` use: for example `api-ms-win-core-com-*` is combase.dll in the schema.
const API_SET_HOSTS: &[(&str, &str)] = &[
    ("api-ms-win-core-synch-", "kernel32.dll"),
    ("api-ms-win-core-processthreads-", "kernel32.dll"),
    ("api-ms-win-core-rtlsupport-", "kernel32.dll"),
    ("api-ms-win-core-errorhandling-", "kernel32.dll"),
    ("api-ms-win-core-interlocked-", "kernel32.dll"),
    ("api-ms-win-core-debug-", "kernel32.dll"),
    ("api-ms-win-core-string-", "kernel32.dll"),
    ("api-ms-win-core-path-", "kernel32.dll"),
    ("api-ms-win-core-heap-", "kernel32.dll"),
    ("api-ms-win-core-file-", "kernel32.dll"),
    ("api-ms-win-core-libraryloader-", "kernel32.dll"),
    ("api-ms-win-core-memory-", "kernel32.dll"),
    ("api-ms-win-core-sysinfo-", "kernel32.dll"),
    ("api-ms-win-core-localization-", "kernel32.dll"),
    ("api-ms-win-core-datetime-", "kernel32.dll"),
    ("api-ms-win-core-console-", "kernel32.dll"),
    ("api-ms-win-core-handle-", "kernel32.dll"),
    ("api-ms-win-core-io-", "kernel32.dll"),
    ("api-ms-win-core-namedpipe-", "kernel32.dll"),
    ("api-ms-win-core-profile-", "kernel32.dll"),
    ("api-ms-win-core-timezone-", "kernel32.dll"),
    ("api-ms-win-core-util-", "kernel32.dll"),
    ("api-ms-win-core-com-", "ole32.dll"),
    ("api-ms-win-crt-", "ucrtbase.dll"),
    ("api-ms-win-ntuser-", "user32.dll"),
    ("api-ms-win-shcore-", "shcore.dll"),
];

/// DLLs that the table answers through another DLL (Issue #3040): `kernelbase.dll` through `kernel32.dll`, `msvcrt.dll` through `ucrtbase.dll`.
const FORWARDERS: &[(&str, &str)] = &[("kernelbase.dll", "kernel32.dll"), ("msvcrt.dll", "ucrtbase.dll")];

fn has_prefix_ci(dll: &str, prefix: &str) -> bool {
    dll.as_bytes()
        .get(..prefix.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(prefix.as_bytes()))
}

/// The DLL that answers `dll` in the wiring table (Issue #3040): an API Set contract goes to its host DLL and a forwarder
/// to the DLL it forwards to, and any other name is its own. The result is one of the names above, or `dll` itself, and
/// is compared without case. `answering_row` uses it for the second match, behind `find_row`, `lookup`, `lookup_call`, `row_index` and `data_row`.
pub fn canonical_dll(dll: &str) -> &str {
    if let Some(&(_, host)) = API_SET_HOSTS.iter().find(|&&(prefix, _)| has_prefix_ci(dll, prefix)) {
        return host;
    }
    match FORWARDERS.iter().find(|&&(from, _)| from.eq_ignore_ascii_case(dll)) {
        Some(&(_, host)) => host,
        None => dll,
    }
}

/// The index of the row that answers `dll!name`, among the `(DLL, API)` pairs that `rows` yields (in row order). The first
/// row whose DLL name is `dll` without case wins; when no row has that name, the first row whose DLL has the same canonical
/// name (`canonical_dll`) wins. So a row that matches the name exactly is never passed over for an API Set match.
/// An ordinal (`#<n>`) is a number of one DLL's export table, so only the exact DLL name answers it (never the canonical DLL).
fn answering_row<'a, I>(rows: impl Fn() -> I, dll: &str, name: &str) -> Option<usize>
where
    I: Iterator<Item = (&'a str, &'a str)>,
{
    rows()
        .position(|(d, n)| n == name && d.eq_ignore_ascii_case(dll))
        .or_else(|| {
            if name.starts_with('#') {
                return None;
            }
            let host = canonical_dll(dll);
            rows().position(|(d, n)| n == name && canonical_dll(d).eq_ignore_ascii_case(host))
        })
}

/// The first row of `rows` that answers `import` (`dll!name`), by the rule of `answering_row`.
pub fn find_row<'a>(rows: &'a [Row], import: &str) -> Option<&'a Row> {
    let (dll, name) = import.rsplit_once('!')?;
    let k = answering_row(|| rows.iter().map(|r| (r.dll.as_str(), r.api.as_str())), dll, name)?;
    rows.get(k)
}

fn extra() -> &'static [ExtraRow] {
    EXTRA.get().map(|v| v.as_slice()).unwrap_or(&[])
}

/// Every row in order: `TABLE`, then the extra rows. (dll, API, runtime function, jmp handler)
fn rows() -> impl Iterator<Item = (&'static str, &'static str, &'static str, &'static str)> {
    TABLE
        .iter()
        .copied()
        .chain(extra().iter().map(|(d, a, f, h)| (d.as_str(), a.as_str(), *f, *h)))
}

/// Prototypes, `ss_dispatch_table` (the function entries followed by one pseudo-VA entry per row
/// of `TABLE`) and `ss_resp_table`. Replaces `dispatch::table` when `resp_wanted`. The table rows
/// are the only copy of the API names: runtime/ss_modules.c reads `ss_resp_table`.
pub fn dispatch_and_resp_tables(entries: &std::collections::BTreeSet<u64>) -> String {
    let mut s = String::from("#include \"ss_modules.h\"\n");
    for (_, _, f, _) in rows() {
        s.push_str(&format!("void {f}(void);\n"));
    }
    s.push_str("\nconst ss_fn_entry ss_dispatch_table[] = {\n");
    for &f in entries {
        s.push_str(&format!("    {{ UINT64_C({f:#x}), f_{f:x} }},\n"));
    }
    for (k, (_, _, f, _)) in rows().enumerate() {
        s.push_str(&format!("    {{ UINT64_C({:#x}), {f} }},\n", resp_va(k)));
    }
    s.push_str(&format!(
        "}};\nconst uint64_t ss_dispatch_count = {};\n\n",
        entries.len() + resp_count()
    ));
    s.push_str("const ss_resp_entry ss_resp_table[] = {\n");
    for (k, (dll, name, f, _)) in rows().enumerate() {
        s.push_str(&format!(
            "    {{ \"{}\", \"{name}\", UINT64_C({:#x}), {f} }},\n",
            dll.to_ascii_lowercase(),
            resp_va(k)
        ));
    }
    s.push_str(&format!("}};\nconst uint64_t ss_resp_count = {};\n\n", resp_count()));
    s
}

fn resp_va(k: usize) -> u64 {
    RESP_VA_BASE + RESP_VA_STEP * (k as u64 + 1)
}

/// Number of rows in the response table (the size of `ss_resp_table` when emitted).
pub fn resp_count() -> usize {
    TABLE.len() + extra().len()
}

/// Data imports (Issue #2928): an import that the guest reads as data and never calls. The IAT slot of the row holds the guest address of the runtime object
/// `object` (runtime/ss_msvcp140.c), not the slot's own VA (image.c, ss_iat_data_value): the guest loads the object pointer from the slot and passes it as `this`.
/// A data row is no function row, so `lookup` does not answer it; gen-tables emits it as `ss_data_slots` (common.c).
pub const DATA_ROWS: &[(&str, &str, &str)] = &[(
    "msvcp140.dll",
    "?cout@std@@3V?$basic_ostream@DU?$char_traits@D@std@@@1@A",
    "ss_msvcp_cout_obj",
)];

/// The runtime object that the IAT slot of the data import `import` (`dll!name`) holds, or None.
/// The row is found as `lookup` finds one (the DLL name without case, then its canonical DLL).
pub fn data_row(import: &str) -> Option<&'static str> {
    let (dll, name) = import.rsplit_once('!')?;
    let k = answering_row(|| DATA_ROWS.iter().map(|&(d, n, _)| (d, n)), dll, name)?;
    Some(DATA_ROWS[k].2)
}

/// The runtime function and handler name for `import` (`dll!name`), or None.
/// The row is the first one that `answering_row` picks: the DLL name without case, then the canonical DLL (`canonical_dll`).
pub fn lookup(import: &str) -> Option<(&'static str, &'static str)> {
    let (dll, name) = import.rsplit_once('!')?;
    let k = answering_row(|| rows().map(|(d, n, _, _)| (d, n)), dll, name)?;
    rows().nth(k).map(|(_, _, f, h)| (f, h))
}

/// Handler names `call_imp:<API>` of the `call [IAT slot]` form (decision 0077), one per row of
/// `TABLE` (then the extra rows), in the same order. Built once (the names are leaked once, one per row).
fn call_handlers() -> &'static [&'static str] {
    static H: std::sync::OnceLock<Vec<&'static str>> = std::sync::OnceLock::new();
    H.get_or_init(|| {
        rows()
            .map(|r| &*Box::leak(format!("call_imp:{}", r.1).into_boxed_str()))
            .collect()
    })
}

/// Like `lookup`, for a `call` that reaches the IAT slot: the runtime function (the same row, so the
/// same `ss_imp_*` as the `jmp [IAT]` thunk) and the handler name `call_imp:<API>`.
pub fn lookup_call(import: &str) -> Option<(&'static str, &'static str)> {
    let k = row_index(import)?;
    Some((rows().nth(k)?.2, call_handlers()[k]))
}

/// The position of the row that answers `import` (`dll!name`) in `rows()`, which is also its entry in `ss_resp_table`
/// (`dispatch_and_resp_tables`). The row is the one that `answering_row` picks, so an API Set import has the row of its host.
pub fn row_index(import: &str) -> Option<usize> {
    let (dll, name) = import.rsplit_once('!')?;
    answering_row(|| rows().map(|(d, n, _, _)| (d, n)), dll, name)
}
