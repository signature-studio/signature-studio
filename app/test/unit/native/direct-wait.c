/* Issue #3202: the consecutive timed-out guest waits of a direct host entry (lift/runtime/ss_direct.h). The entry stops when the limit is reached, and a wake or a
 * changed value starts the count again. Built and run by app/test/unit/direct-wait.test.ts. */
#include <stdio.h>
#include <stdlib.h>

#include "ss_direct.h"

static void expect(int ok, const char *what)
{
    if (!ok) {
        fprintf(stderr, "FAIL: %s\n", what);
        exit(1);
    }
}

int main(void)
{
    unsigned t = 0, i;

    for (i = 1; i < SS_DIRECT_WAIT_TIMEOUT_LIMIT; i++) expect(!ss_direct_wait_expired(&t, 2), "a timeout below the limit does not stop the entry");
    expect(ss_direct_wait_expired(&t, 2), "the timeout at the limit stops the entry");

    t = 0;
    for (i = 0; i < SS_DIRECT_WAIT_TIMEOUT_LIMIT - 1; i++) (void)ss_direct_wait_expired(&t, 2);
    expect(!ss_direct_wait_expired(&t, 0), "a woken wait resets the count");
    for (i = 0; i < SS_DIRECT_WAIT_TIMEOUT_LIMIT - 1; i++) expect(!ss_direct_wait_expired(&t, 2), "the count starts again after a wake");

    t = 0;
    for (i = 0; i < SS_DIRECT_WAIT_TIMEOUT_LIMIT - 1; i++) (void)ss_direct_wait_expired(&t, 2);
    expect(!ss_direct_wait_expired(&t, 1), "a changed value resets the count");
    expect(!ss_direct_wait_expired(&t, 2), "a timeout after the reset is the first again");

    puts("ok");
    return 0;
}
