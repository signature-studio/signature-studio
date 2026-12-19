/* mscoree.dll (the .NET runtime host), Issue #2543: the names that the records show it answers, without a CLR (no .NET runtime is modelled, so no managed code runs; the runtime itself is a later task, PIN-12). Same convention as ss_d3d.h for the rows:
 * arguments in R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9), from the fifth on on the guest stack (ss_arg); the result in R[0].
 *
 * mscoree.dll!_CorDllMain(rcx hInstance, rdx dwReason, r8 lpReserved) returns BOOL: the entry import of a managed DLL. inputs/plugin-classes.tsv and inputs/installer-files.tsv
 * record that FLMManagedBridge_x64.dll and FLMManaged.dll import mscoree.dll, but they record DLL names only: that _CorDllMain is the name they import is an assumption.
 * mscoree.dll!CorExitProcess(ecx exitCode) returns void: the process exit of the runtime. ss_modules.c records it (the process-exit helper of dsp_ippv2_x64.dll looks it up by name).
 * It is an exit request, so it stops the run by name (ss_stop), as ExitProcess does (ss_proc.c). */
#pragma once

void ss_imp__CorDllMain(void);
void ss_imp_CorExitProcess(void);
