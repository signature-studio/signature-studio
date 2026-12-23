/* Walls of the FL Studio Mobile body (Plugins\Fruity\Generators\FL Studio Mobile\FL Studio Mobile_x64.dll) for ws2_32 and iphlpapi, "no network" answers (Issue #2711). Same convention as ss_imports.h:
 * arguments in R[1] (rcx), R[2] (rdx), ...; the Win32 return value in R[0]. A build reaches a function only through its row of harness/seeds/ship6-imports.txt. The file is ss_wall_net.c. */
#pragma once

/* ws2_32 by ordinal (the rows name the number; the name is the one of Wine's ws2_32.spec, the native ordinal). */
void ss_imp_accept(void);          /* ws2_32!#1 */
void ss_imp_bind(void);            /* ws2_32!#2 */
void ss_imp_closesocket(void);     /* ws2_32!#3 */
void ss_imp_connect(void);         /* ws2_32!#4 */
void ss_imp_getsockname(void);     /* ws2_32!#6 */
void ss_imp_htonl(void);           /* ws2_32!#8 */
void ss_imp_htons(void);           /* ws2_32!#9 */
void ss_imp_inet_addr(void);       /* ws2_32!#11 */
void ss_imp_listen(void);          /* ws2_32!#13 */
void ss_imp_recv(void);            /* ws2_32!#16 */
void ss_imp_recvfrom(void);        /* ws2_32!#17 */
void ss_imp_select(void);          /* ws2_32!#18 */
void ss_imp_send(void);            /* ws2_32!#19 */
void ss_imp_sendto(void);          /* ws2_32!#20 */
void ss_imp_setsockopt(void);      /* ws2_32!#21 */
void ss_imp_shutdown(void);        /* ws2_32!#22 */
void ss_imp_socket(void);          /* ws2_32!#23 */
void ss_imp_gethostname(void);     /* ws2_32!#57 */
void ss_imp_WSAStartup(void);      /* ws2_32!#115 */
void ss_imp_WSACleanup(void);      /* ws2_32!#116 */
void ss_imp_getpeername(void);     /* ws2_32!#5 */
void ss_imp_getsockopt(void);      /* ws2_32!#7 */
void ss_imp_ioctlsocket(void);     /* ws2_32!#10 */
void ss_imp_inet_ntoa(void);       /* ws2_32!#12 */
void ss_imp_ntohl(void);           /* ws2_32!#14 */
void ss_imp_ntohs(void);           /* ws2_32!#15 */
void ss_imp_WSAGetLastError(void); /* ws2_32!#111 */
void ss_imp_WSASetLastError(void); /* ws2_32!#112 */
void ss_imp___WSAFDIsSet(void);    /* ws2_32!#151 */

/* ws2_32 by name (Issue #2915: getaddrinfo, freeaddrinfo; Issue #2892: the rest). */
void ss_imp_WSACloseEvent(void);
void ss_imp_WSAIoctl(void);
void ss_imp_getaddrinfo(void);
void ss_imp_freeaddrinfo(void);
void ss_imp_inet_pton(void);
void ss_imp_inet_ntop(void);

/* iphlpapi by name. */
void ss_imp_GetAdaptersInfo(void);
