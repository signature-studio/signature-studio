/* Issue #2711 (PROVISIONAL, "no network" answers; ss_wall_net.h): the ws2_32 and iphlpapi imports of the FL Studio Mobile body. Same convention as ss_act1_net.c (decision 0213):
 * NOT A NETWORK MODEL. No socket is made, no byte is sent, and Winsock is never started: WSAStartup always fails with WSASYSNOTREADY (Learn WSAStartup: "The underlying network subsystem
 * is not ready for network communication").
 * Every other ws2_32 call that needs a started Winsock answers WSANOTINITIALISED with the failure value of its page (Learn: "A successful WSAStartup call must occur before using this function").
 * htonl, htons and inet_addr need no state and are computed. inet_addr reads the dotted-decimal form a.b.c.d only; the other forms of its page, and a NULL cp, answer INADDR_NONE
 * (a choice: the body's addresses are not measured).
 * GetAdaptersInfo: ERROR_NO_DATA ("No adapter information exists for the local computer"), and ERROR_INVALID_PARAMETER when pOutBufLen is NULL.
 * Arguments in R[1] (rcx), R[2] (rdx), ...; the result in R[0]; the last error through ss_set_last_error. */
#include <stdint.h>
#include <stdio.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_wall_net.h"

#define SS_WSA_NOTINITIALISED      10093u
#define SS_WSA_SYSNOTREADY         10091u
#define SS_WSAEAFNOSUPPORT         10047u
#define SS_WSAENOBUFS              10055u
#define SS_AF_INET                 2u
#define SS_AF_INET6                23u
#define SS_ERROR_INVALID_PARAMETER 87u
#define SS_ERROR_NO_DATA           232u
#define SS_SOCKET_ERROR            UINT64_MAX   /* int -1; a caller of an int result reads the low 32 bits */
#define SS_INVALID_SOCKET          UINT64_MAX   /* SOCKET is 64 bits on x64 */
#define SS_INADDR_NONE             0xFFFFFFFFu

static void not_started(uint64_t failure)
{
    ss_set_last_error(SS_WSA_NOTINITIALISED);
    R[0] = failure;
}

void ss_imp_accept(void) { not_started(SS_INVALID_SOCKET); }
void ss_imp_socket(void) { not_started(SS_INVALID_SOCKET); }
void ss_imp_bind(void) { not_started(SS_SOCKET_ERROR); }
void ss_imp_closesocket(void) { not_started(SS_SOCKET_ERROR); }
void ss_imp_connect(void) { not_started(SS_SOCKET_ERROR); }
void ss_imp_getsockname(void) { not_started(SS_SOCKET_ERROR); }
void ss_imp_listen(void) { not_started(SS_SOCKET_ERROR); }
void ss_imp_recv(void) { not_started(SS_SOCKET_ERROR); }
void ss_imp_recvfrom(void) { not_started(SS_SOCKET_ERROR); }
void ss_imp_select(void) { not_started(SS_SOCKET_ERROR); }
void ss_imp_send(void) { not_started(SS_SOCKET_ERROR); }
void ss_imp_sendto(void) { not_started(SS_SOCKET_ERROR); }
void ss_imp_setsockopt(void) { not_started(SS_SOCKET_ERROR); }
void ss_imp_shutdown(void) { not_started(SS_SOCKET_ERROR); }
void ss_imp_gethostname(void) { not_started(SS_SOCKET_ERROR); }
void ss_imp_WSACleanup(void) { not_started(SS_SOCKET_ERROR); }
void ss_imp_getpeername(void) { not_started(SS_SOCKET_ERROR); }
void ss_imp_WSAIoctl(void) { not_started(SS_SOCKET_ERROR); }
/* WSACloseEvent: BOOL, FALSE with WSANOTINITIALISED (no event was made: WSACreateEvent needs a started Winsock). */
void ss_imp_WSACloseEvent(void) { not_started(0); }

void ss_imp_WSAStartup(void) { R[0] = SS_WSA_SYSNOTREADY; }

/* Issue #2915 (Vital.vst3): the ws2_32 imports of the Vital body that no earlier row answered. Ordinals 7, 10 and 12 are getsockopt, ioctlsocket and inet_ntoa
 * (Wine's ws2_32.spec, the native ordinals); they need a started Winsock, so they answer as the calls above do. getaddrinfo fails the same way. freeaddrinfo
 * frees a list that only getaddrinfo returns, and getaddrinfo never returns one here: a non-NULL pointer stops the run. */
void ss_imp_getsockopt(void) { not_started(SS_SOCKET_ERROR); }
void ss_imp_ioctlsocket(void) { not_started(SS_SOCKET_ERROR); }
void ss_imp_inet_ntoa(void) { not_started(0); }
/* getaddrinfo returns the error code itself (not SOCKET_ERROR): WSANOTINITIALISED, as the other name resolution needs a started Winsock. */
void ss_imp_getaddrinfo(void) { not_started(SS_WSA_NOTINITIALISED); }

void ss_imp_freeaddrinfo(void)
{
    if (R[1] != 0) ss_stop("freeaddrinfo", "a list that getaddrinfo did not return (getaddrinfo fails here, so none exists)");
}

void ss_imp_htonl(void)
{
    uint32_t v = (uint32_t)R[1];

    R[0] = ((v & 0xFFu) << 24) | ((v & 0xFF00u) << 8) | ((v >> 8) & 0xFF00u) | (v >> 24);
}

void ss_imp_htons(void)
{
    uint16_t v = (uint16_t)R[1];

    R[0] = (uint16_t)((v >> 8) | (v << 8));
}

/* ntohl and ntohs reverse the bytes as htonl and htons do (MSDN: the same conversion in both directions). */
void ss_imp_ntohl(void) { ss_imp_htonl(); }
void ss_imp_ntohs(void) { ss_imp_htons(); }

/* ws2_32!WSASetLastError (ordinal 112): VOID f(int iError rcx). The code becomes the thread's last error (MSDN: WSAGetLastError and GetLastError share it). */
void ss_imp_WSASetLastError(void) { ss_set_last_error((uint32_t)R[1]); }

/* ws2_32!WSAGetLastError (ordinal 111): int f(void). The thread's last error, the value kernel32!GetLastError gives (ss_imports.c). */
void ss_imp_WSAGetLastError(void) { ss_imp_GetLastError(); }

/* ws2_32!__WSAFDIsSet (ordinal 151): int f(SOCKET s rcx, fd_set *set rdx). An fd_set is a u_int fd_count followed by the SOCKET array fd_array (8 bytes
 * each on x64). The result is nonzero when s is one of the first fd_count entries. A NULL set and a fd_count above FD_SETSIZE (64) are not sets the page
 * allows: the run stops by name. */
#define SS_FD_SETSIZE 64u
void ss_imp___WSAFDIsSet(void)
{
    uint64_t s = R[1], p = R[2];
    uint32_t count, i;

    R[0] = 0;
    if (p == 0) {
        fprintf(stderr, "fle: __WSAFDIsSet: fd_set is NULL\n");
        ss_fatal_stop(__func__);
    }
    count = (uint32_t)ss_ld(p, 4);
    if (count > SS_FD_SETSIZE) {
        fprintf(stderr, "fle: __WSAFDIsSet: fd_count %u is above FD_SETSIZE (%u)\n", count, SS_FD_SETSIZE);
        ss_fatal_stop(__func__);
    }
    for (i = 0; i < count; i++) {
        if (ss_ld(p + 8 + 8 * (uint64_t)i, 8) == s) {
            R[0] = 1;
            return;
        }
    }
}

/* The a.b.c.d form of the guest string at p: four parts of 1 to 3 decimal digits, each at most 255. *out gets the four octets in the
 * byte order of an IN_ADDR (the first octet in the lowest byte). Returns 0 when the text is not that form. */
static int ws_parse_v4(uint64_t p, uint32_t *out)
{
    uint32_t addr = 0;
    unsigned part = 0, digits = 0, value = 0;

    for (;;) {
        uint8_t c = (uint8_t)ss_ld(p++, 1);

        if (c >= '0' && c <= '9' && digits < 3) {
            value = value * 10u + (unsigned)(c - '0');
            digits++;
            continue;
        }
        if ((c != '.' && c != 0) || digits == 0 || value > 255u || part == 4) return 0;
        addr |= value << (8 * part);
        part++;
        digits = 0;
        value = 0;
        if (c == 0) break;
    }
    if (part != 4) return 0;
    *out = addr;
    return 1;
}

void ss_imp_inet_addr(void)
{
    uint32_t addr = 0;

    R[0] = R[1] != 0 && ws_parse_v4(R[1], &addr) ? addr : SS_INADDR_NONE;
}

/* ws2_32!inet_pton: INT inet_pton(INT Family, PCSTR pszAddrString, PVOID pAddrBuf). MSDN: 1 when the string is a valid address of Family, 0 when it
 * is not, and -1 with WSAEAFNOSUPPORT when Family is not supported. AF_INET takes the a.b.c.d form (ws_parse_v4, a choice: the page gives no grammar)
 * and stores the four octets at pAddrBuf in network byte order. AF_INET6 is not modeled: it stops the run. A NULL string or buffer is not described.
 * Arguments: Family rcx (R[1]), pszAddrString rdx (R[2]), pAddrBuf r8 (R[8]). */
void ss_imp_inet_pton(void)
{
    uint32_t family = (uint32_t)R[1];
    uint32_t addr = 0;

    if (family == SS_AF_INET6) {
        fprintf(stderr, "fle: inet_pton(AF_INET6): the IPv6 text form is not modeled\n");
        ss_fatal_stop(__func__);
    }
    if (family != SS_AF_INET) {
        ss_set_last_error(SS_WSAEAFNOSUPPORT);
        R[0] = SS_SOCKET_ERROR;
        return;
    }
    if (R[2] == 0 || R[8] == 0) {
        fprintf(stderr, "fle: inet_pton: NULL string or buffer (not described by the page)\n");
        ss_fatal_stop(__func__);
    }
    if (!ws_parse_v4(R[2], &addr)) {
        R[0] = 0;
        return;
    }
    ss_st(R[8], 4, addr);
    R[0] = 1;
}

/* ws2_32!inet_ntop: PCSTR inet_ntop(INT Family, PVOID pAddr, PSTR pStringBuf, size_t StringBufSize). MSDN: the buffer pointer on success, NULL on
 * failure (WSAEAFNOSUPPORT for a Family that is not supported). AF_INET writes the dotted-decimal text with its terminating NUL. A buffer that is too
 * short gets WSAENOBUFS (a choice: the page gives no code for it). AF_INET6 is not modeled: it stops the run.
 * Arguments: Family rcx (R[1]), pAddr rdx (R[2]), pStringBuf r8 (R[8]), StringBufSize r9 (R[9]). */
void ss_imp_inet_ntop(void)
{
    uint32_t family = (uint32_t)R[1];
    uint32_t addr;
    char text[16];
    size_t n, i;

    if (family == SS_AF_INET6) {
        fprintf(stderr, "fle: inet_ntop(AF_INET6): the IPv6 text form is not modeled\n");
        ss_fatal_stop(__func__);
    }
    if (family != SS_AF_INET) {
        ss_set_last_error(SS_WSAEAFNOSUPPORT);
        R[0] = 0;
        return;
    }
    if (R[2] == 0 || R[8] == 0) {
        fprintf(stderr, "fle: inet_ntop: NULL address or buffer (not described by the page)\n");
        ss_fatal_stop(__func__);
    }
    addr = (uint32_t)ss_ld(R[2], 4);
    n = (size_t)snprintf(text, sizeof text, "%u.%u.%u.%u", addr & 0xFFu, (addr >> 8) & 0xFFu, (addr >> 16) & 0xFFu, addr >> 24);
    if (R[9] <= n) {
        ss_set_last_error(SS_WSAENOBUFS);
        R[0] = 0;
        return;
    }
    for (i = 0; i <= n; i++) ss_st(R[8] + i, 1, (uint8_t)text[i]);
    R[0] = R[8];
}

void ss_imp_GetAdaptersInfo(void)
{
    R[0] = R[2] == 0 ? SS_ERROR_INVALID_PARAMETER : SS_ERROR_NO_DATA;
}
