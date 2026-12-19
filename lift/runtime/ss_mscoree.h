/* mscoree.dll (the .NET runtime host), Issue #2543: the names that the images of the repository import from it, answered without a CLR (no .NET runtime is modelled, so no managed code runs; the runtime itself is a later task, PIN-12). Same convention as ss_imports.h for the rows:
 * arguments in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9), from the fifth on on the guest stack (ss_arg); the Win32 result in R[0]; the guest return address stays on the stack for the caller's ret.
 *
 * mscoree.dll!_CorDllMain(rcx hInstance, rdx dwReason, r8 lpReserved) returns BOOL: the entry import of a managed DLL (its PE entry point jumps through this import). FLMManagedBridge_x64.dll and FLMManaged.dll
 * (checked in the import tables of both DLLs under lift/out-app) import it and nothing else from mscoree.dll.
 * mscoree.dll!CorExitProcess(ecx exitCode) returns void: the process exit of the runtime. ss_modules.c records it (the process-exit helper of dsp_ippv2_x64.dll looks it up by name). */
#pragma once

void ss_imp__CorDllMain(void);
void ss_imp_CorExitProcess(void);
