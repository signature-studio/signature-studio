/* Real online WinINet session layer (L-106): replaces offline stubs with live browser connectivity
 * through the same-origin /_net HTTP relay (env.ss_js_online + ss_act1_net.c over env.ss_js_http_*).
 * Zero #ifdefs, zero offline mode fallbacks. */
#include <stdint.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_wininet.h"

#define SS_INET_HANDLE_BASE               UINT64_C(0x7FFAB0000000)
#define SS_INET_MAX                       256u
#define SS_INTERNET_CONNECTION_LAN        0x00000002u
#define SS_ERROR_INVALID_PARAMETER        87u
#define SS_ERROR_INTERNET_CANNOT_CONNECT  12029u

extern int ss_js_online(void);

extern int ss_act1_close_handle(uint64_t h) __attribute__((weak));
extern int ss_act1_handle_live(uint64_t h) __attribute__((weak));
extern uint64_t ss_act1_open_url(uint64_t session, uint64_t url, uint64_t headers, uint32_t headers_len, uint32_t flags) __attribute__((weak));
extern void ss_act1_note_open_url(uint64_t url, uint64_t headers, uint32_t flags) __attribute__((weak));

typedef struct {
    int live;
    uint64_t handle;
    uint32_t timeouts[3]; /* CONNECT (2), SEND (5), RECEIVE (6) in ms */
    char user_agent[256];
} inet_session;

static inet_session inet_sess[SS_INET_MAX];
static uint64_t inet_seq;

static int inet_slot(uint64_t h)
{
    unsigned i;

    if (h <= SS_INET_HANDLE_BASE || (h - SS_INET_HANDLE_BASE) % 4u != 0u) return -1;
    for (i = 0; i < SS_INET_MAX; i++) {
        if (inet_sess[i].live && inet_sess[i].handle == h) return (int)i;
    }
    return -1;
}

int ss_inet_session_live(uint64_t h)
{
    return inet_slot(h) >= 0;
}

const char *ss_inet_session_user_agent(uint64_t h)
{
    int k = inet_slot(h);

    return k >= 0 ? inet_sess[k].user_agent : NULL;
}

uint32_t ss_inet_session_recv_timeout(uint64_t h)
{
    int k = inet_slot(h);

    if (k < 0) return 15000u;
    return inet_sess[k].timeouts[2] ? inet_sess[k].timeouts[2] : 15000u;
}

/* wininet!InternetGetConnectedState: BOOL f(LPDWORD lpdwFlags rcx, DWORD dwReserved edx). */
void ss_imp_InternetGetConnectedState(void)
{
    int online;

    if ((uint32_t)R[2] != 0u) {
        ss_set_last_error(SS_ERROR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    online = ss_js_online() != 0;
    if (R[1] != 0) ss_st(R[1], 4, online ? SS_INTERNET_CONNECTION_LAN : 0u);
    R[0] = online ? 1u : 0u;
}

/* wininet!InternetOpenW: HINTERNET f(LPCWSTR lpszAgent rcx, DWORD dwAccessType edx, LPCWSTR lpszProxy r8, LPCWSTR lpszProxyBypass r9, DWORD dwFlags [5]). */
void ss_imp_InternetOpenW(void)
{
    unsigned i, j;
    uint64_t agent = R[1];

    for (i = 0; i < SS_INET_MAX; i++) {
        if (!inet_sess[i].live) break;
    }
    if (i == SS_INET_MAX) {
        ss_set_last_error(8u); /* ERROR_NOT_ENOUGH_MEMORY */
        R[0] = 0;
        return;
    }
    memset(&inet_sess[i], 0, sizeof inet_sess[i]);
    inet_sess[i].live = 1;
    inet_sess[i].handle = SS_INET_HANDLE_BASE + 4u * (++inet_seq);
    if (agent != 0) {
        for (j = 0; j + 1u < sizeof inet_sess[i].user_agent; j++) {
            uint16_t c = (uint16_t)ss_ld(agent + 2u * j, 2);
            if (c == 0) break;
            inet_sess[i].user_agent[j] = (c >= 0x20u && c < 0x7fu) ? (char)c : ' ';
        }
        inet_sess[i].user_agent[j] = 0;
    }
    R[0] = inet_sess[i].handle;
}

/* wininet!InternetSetOptionW: BOOL f(HINTERNET rcx, DWORD dwOption edx, LPVOID lpBuffer r8, DWORD dwBufferLength r9d). */
void ss_imp_InternetSetOptionW(void)
{
    uint64_t h = R[1];
    int k = inet_slot(h);
    uint32_t opt = (uint32_t)R[2], len = (uint32_t)R[9];

    if (h != 0 && k < 0 && !(ss_act1_handle_live && ss_act1_handle_live(h))) {
        ss_set_last_error(6u); /* ERROR_INVALID_HANDLE */
        R[0] = 0;
        return;
    }
    if (k >= 0 && (opt == 2u || opt == 5u || opt == 6u) && len == 4u && R[8] != 0) {
        inet_sess[k].timeouts[opt == 2u ? 0 : opt == 5u ? 1 : 2] = (uint32_t)ss_ld(R[8], 4);
    }
    R[0] = 1;
}

/* wininet!InternetOpenUrlW: HINTERNET f(HINTERNET rcx, LPCWSTR lpszUrl rdx, LPCWSTR lpszHeaders r8, DWORD dwHeadersLength r9d, DWORD dwFlags [5], DWORD_PTR dwContext [6]). */
void ss_imp_InternetOpenUrlW(void)
{
    uint64_t h = R[1], url = R[2], hdrs = R[8];
    uint32_t hdr_len = (uint32_t)R[9];
    uint32_t flags = (uint32_t)ss_arg(5);

    if (inet_slot(h) < 0 || url == 0) {
        ss_set_last_error(SS_ERROR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (ss_act1_open_url) {
        R[0] = ss_act1_open_url(h, url, hdrs, hdr_len, flags);
        return;
    }
    if (ss_act1_note_open_url) ss_act1_note_open_url(url, hdrs, flags);
    ss_set_last_error(SS_ERROR_INTERNET_CANNOT_CONNECT);
    R[0] = 0;
}

/* wininet!InternetCloseHandle: BOOL f(HINTERNET rcx). */
void ss_imp_InternetCloseHandle(void)
{
    int k = inet_slot(R[1]);

    if (k < 0 && ss_act1_close_handle && ss_act1_close_handle(R[1])) {
        R[0] = 1;
        return;
    }
    if (k < 0) {
        ss_set_last_error(6u); /* ERROR_INVALID_HANDLE */
        R[0] = 0;
        return;
    }
    inet_sess[k].live = 0;
    inet_sess[k].handle = 0;
    R[0] = 1;
}
