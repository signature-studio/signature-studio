/* Issue #2711: the "no network" answers of runtime/ss_wall_net.c, run natively. The guest addresses are real pointers (the native ss_addr is a cast), and SetLastError is recorded here.
 * net_walls.rs compiles this file with ss_wall_net.c. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_wall_net.h"

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define WSANOTINITIALISED 10093u

uint64_t R[16];
static uint32_t last_error;

void ss_set_last_error(uint32_t code) { last_error = code; }
void ss_imp_GetLastError(void) { R[0] = last_error; }

/* ss_wall_net.c stops by name (ss_stop, ss_env.c) when freeaddrinfo gets a list that getaddrinfo never returned. This harness does not link ss_env.c, so the stop is a plain abort. */
void ss_stop(const char *api, const char *why)
{
    fprintf(stderr, "fle: %s: %s\n", api, why);
    abort();
}

static uint64_t call(void (*f)(void), uint64_t a1, uint64_t a2)
{
    R[1] = a1;
    R[2] = a2;
    f();
    return R[0];
}

static uint32_t inet(const char *s)
{
    return (uint32_t)call(ss_imp_inet_addr, (uint64_t)(uintptr_t)s, 0);
}

/* The Winsock functions that need a started Winsock: WSANOTINITIALISED, and the failure value of their page. */
static void check_not_started(void)
{
    static const struct { void (*f)(void); int returns_socket; } fns[] = {
        { ss_imp_accept, 1 }, { ss_imp_socket, 1 },
        { ss_imp_bind, 0 }, { ss_imp_closesocket, 0 }, { ss_imp_connect, 0 }, { ss_imp_getsockname, 0 },
        { ss_imp_listen, 0 }, { ss_imp_recv, 0 }, { ss_imp_recvfrom, 0 }, { ss_imp_select, 0 },
        { ss_imp_send, 0 }, { ss_imp_sendto, 0 }, { ss_imp_setsockopt, 0 }, { ss_imp_shutdown, 0 },
        { ss_imp_gethostname, 0 }, { ss_imp_WSACleanup, 0 },
    };
    size_t i;

    for (i = 0; i < sizeof fns / sizeof fns[0]; i++) {
        uint64_t r;

        last_error = 0;
        r = call(fns[i].f, 1, 0);
        CHECK((uint32_t)r == 0xFFFFFFFFu);
        if (fns[i].returns_socket) CHECK(r == UINT64_C(0xFFFFFFFFFFFFFFFF));
        CHECK(last_error == WSANOTINITIALISED);
    }
}

static void check_wsastartup_fails(void)
{
    uint8_t wsadata[400];
    uint64_t r;

    r = call(ss_imp_WSAStartup, 0x0202, (uint64_t)(uintptr_t)wsadata);
    CHECK((uint32_t)r == 10091u);   /* WSASYSNOTREADY */
}

static void check_htons_htonl(void)
{
    CHECK((uint16_t)call(ss_imp_htons, 0x1234, 0) == 0x3412u);
    CHECK((uint16_t)call(ss_imp_htons, 0xABCD, 0) == 0xCDABu);
    CHECK((uint32_t)call(ss_imp_htonl, 0x12345678u, 0) == 0x78563412u);
    CHECK((uint32_t)call(ss_imp_htonl, 0x00000001u, 0) == 0x01000000u);
}

/* a.b.c.d only: the 1-3 part forms of the inet_addr page are a choice of ss_wall_net.c and answer INADDR_NONE */
static void check_inet_addr(void)
{
    CHECK(inet("127.0.0.1") == 0x0100007Fu);
    CHECK(inet("192.168.0.1") == 0x0100A8C0u);
    CHECK(inet("10.20.30.40") == 0x281E140Au);
    CHECK(inet("0.0.0.0") == 0u);
    CHECK(inet("") == 0xFFFFFFFFu);
    CHECK(inet("1.2.3") == 0xFFFFFFFFu);
    CHECK(inet("1.2.3.4.5") == 0xFFFFFFFFu);
    CHECK(inet("256.1.1.1") == 0xFFFFFFFFu);
    CHECK(inet("1234.1.1.1") == 0xFFFFFFFFu);
    CHECK(inet("1..2.3") == 0xFFFFFFFFu);
    CHECK(inet("1.2.3.4 ") == 0xFFFFFFFFu);
    CHECK(inet("a.b.c.d") == 0xFFFFFFFFu);
    CHECK((uint32_t)call(ss_imp_inet_addr, 0, 0) == 0xFFFFFFFFu);
}

static void check_get_adapters_info(void)
{
    uint8_t buf[16];
    uint32_t size = 16;

    CHECK((uint32_t)call(ss_imp_GetAdaptersInfo, (uint64_t)(uintptr_t)buf, (uint64_t)(uintptr_t)&size) == 232u);
    CHECK(size == 16u);
    CHECK((uint32_t)call(ss_imp_GetAdaptersInfo, (uint64_t)(uintptr_t)buf, 0) == 87u);
}

/* ws2_32!WSAGetLastError (Issue #2892): the code WSASetLastError or a failed call left in the thread, the value GetLastError gives. */
static void check_wsa_get_last_error(void)
{
    last_error = WSANOTINITIALISED;
    CHECK(call(ss_imp_WSAGetLastError, 0, 0) == WSANOTINITIALISED);
}

int main(void)
{
    check_not_started();
    check_wsastartup_fails();
    check_htons_htonl();
    check_inet_addr();
    check_get_adapters_info();
    check_wsa_get_last_error();
    return 0;
}
