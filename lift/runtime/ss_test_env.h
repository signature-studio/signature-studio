/* decision 0243: the environment variables that switch diagnostics and test entries of the harness on (SS_G3_SCRIPT, SS_FRUITY_STOP_AT, B2D1_CHECK ...) are read through SS_TEST_GETENV.
 * Native (the tests): getenv. wasm (the product): nothing is read (a null constant, so the test entries are not compiled in). A wasm TEST build (lift/harness/parity/make-test-tree.sh: the node snapshot rows,
 * the reference project) is made in a COPY of the tree in which this one file is replaced by lift/harness/parity/ss_test_env_wasm.h (getenv) and the objects that include it are compiled again: there is no
 * -D and no flag, the product tree and its build are the same whether or not a test build exists. Parameters that the manifest or the page passes (SS_FRUITY_MAX_CALLS, SS_FRUITY_SECONDS,
 * the seed lists, SS_MONITOR_W / H, SS_DWM_HZ ...) are read with getenv in both. */
#ifndef SS_TEST_ENV_H
#define SS_TEST_ENV_H
#include <stdlib.h>
#ifdef __EMSCRIPTEN__
#define SS_TEST_GETENV(name) ((const char *)0)
#else
#define SS_TEST_GETENV(name) getenv(name)
#endif
#endif
