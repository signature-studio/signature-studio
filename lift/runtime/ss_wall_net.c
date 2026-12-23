/* Issue #2711 (PROVISIONAL, "no network" answers; ss_wall_net.h): the ws2_32 and iphlpapi imports of the FL Studio Mobile body. Same convention as ss_act1_net.c (decision 0213):
 * NOT A NETWORK MODEL. No socket is made, no byte is sent, and Winsock is never started: WSAStartup always fails with WSASYSNOTREADY (Learn WSAStartup: "The underlying network subsystem
 * is not ready for network communication").
 * Every other ws2_32 call that needs a started Winsock answers WSANOTINITIALISED with the failure value of its page (Learn: "A successful WSAStartup call must occur before using this function").
 * htonl, htons and inet_addr need no state and are computed. inet_addr reads the dotted-decimal form a.b.c.d only; the other forms of its page, and a NULL cp, answer INADDR_NONE
 * (a choice: the body's addresses are not measured).
 * GetAdaptersInfo: ERROR_NO_DATA ("No adapter information exists for the local computer"), and ERROR_INVALID_PARAMETER when pOutBufLen is NULL.
 * Arguments in R[1] (rcx), R[2] (rdx), ...; the result in R[0]; the last error through ss_set_last_error. */
#include <stdint.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_wall_net.h"

#define SS_WSA_NOTINITIALISED      10093u
#define SS_WSA_SYSNOTREADY         10091u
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

void ss_imp_WSAStartup(void) { R[0] = SS_WSA_SYSNOTREADY; }

/* Issue #2915 (Vital.vst3): the ws2_32 imports of the Vital body that no earlier row answered. Ordinals 7, 10 and 12 are getsockopt, ioctlsocket and inet_ntoa
 * (Wine's ws2_32.spec, the native ordinals); they need a started Winsock, so they answer as the calls above do. getaddrinfo fails the same way. freeaddrinfo
 * frees a list that only getaddrinfo returns, and getaddrinfo never returns one here: a non-NULL pointer stops the run. __WSAFDIsSet (ordinal 151, the
 * FD_ISSET macro's function) needs no state: an fd_set is a u_int count and the SOCKET array from offset 8 (x64). */
void ss_imp_getsockopt(void) { not_started(SS_SOCKET_ERROR); }
void ss_imp_ioctlsocket(void) { not_started(SS_SOCKET_ERROR); }
void ss_imp_inet_ntoa(void) { not_started(0); }
void ss_imp_getaddrinfo(void) { not_started(SS_WSA_NOTINITIALISED); }

void ss_imp_freeaddrinfo(void)
{
    if (R[1] != 0) ss_stop("freeaddrinfo", "a list that getaddrinfo did not return (getaddrinfo fails here, so none exists)");
}

void ss_imp___WSAFDIsSet(void)
{
    uint64_t fd = R[1], set = R[2];
    uint32_t n = (uint32_t)ss_ld(set, 4), i;

    for (i = 0; i < n; i++) {
        if (ss_ld(set + 8u + 8u * i, 8) == fd) {
            R[0] = 1;
            return;
        }
    }
    R[0] = 0;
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

void ss_imp_inet_addr(void)
{
    uint64_t p = R[1];
    uint32_t addr = 0;
    unsigned part = 0, digits = 0, value = 0;

    if (p == 0) {
        R[0] = SS_INADDR_NONE;
        return;
    }
    for (;;) {
        uint8_t c = (uint8_t)ss_ld(p++, 1);

        if (c >= '0' && c <= '9' && digits < 3) {
            value = value * 10u + (unsigned)(c - '0');
            digits++;
            continue;
        }
        if ((c != '.' && c != 0) || digits == 0 || value > 255u || part == 4) {
            R[0] = SS_INADDR_NONE;
            return;
        }
        addr |= value << (8 * part);
        part++;
        digits = 0;
        value = 0;
        if (c == 0) break;
    }
    R[0] = part == 4 ? addr : SS_INADDR_NONE;
}

void ss_imp_GetAdaptersInfo(void)
{
    R[0] = R[2] == 0 ? SS_ERROR_INVALID_PARAMETER : SS_ERROR_NO_DATA;
}
