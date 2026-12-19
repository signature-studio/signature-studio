/* Issue #2543: the mscoree.dll answers of runtime/ss_mscoree.c, run natively. The mode is the first argument: "dll_main" checks that _CorDllMain returns FALSE with the last error 1114 and
 * that the run goes on; "exit_process" checks that CorExitProcess stops the run by name, with the exit code in ecx. mscoree_answers.rs compiles this file with ss_mscoree.c. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_mscoree.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define SS_STOP_STATUS 3

uint64_t R[16];
static uint32_t last_error;

void ss_set_last_error(uint32_t code) { last_error = code; }
void ss_stop(const char *api, const char *why) { fprintf(stderr, "ss_stop %s %s\n", api, why); exit(SS_STOP_STATUS); }
void ss_warn(const char *api, uint64_t value) { (void)api; (void)value; }

int main(int argc, char **argv)
{
    if (argc != 2) return 2;
    if (strcmp(argv[1], "dll_main") == 0) {
        R[0] = 1;
        ss_imp__CorDllMain();
        CHECK(R[0] == 0);
        CHECK(last_error == 1114u);
        printf("ok _CorDllMain\n");
        return 0;
    }
    if (strcmp(argv[1], "exit_process") == 0) {
        R[1] = 42;
        ss_imp_CorExitProcess();
        fprintf(stderr, "FAIL: CorExitProcess returned\n");
        return 1;
    }
    return 2;
}
