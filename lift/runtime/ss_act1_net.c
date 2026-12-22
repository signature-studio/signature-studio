/* Real online WinINet HTTP client (L-106): implements all HTTP WinINet imports over non-blocking
 * env.ss_js_http_* host imports (backed by same-origin POST /_net relay in app/worker/index.ts & vite.config.ts).
 * Cooperative yielding via ss_thread_sleep / ss_tp_wait ensures zero UI or audio stalls.
 * Zero #ifdefs, zero offline mode fallbacks; log lines still redact query values and header values. */
#include <ctype.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_imports.h"
#include "ss_wininet.h"
#include "ss_act1_net.h"
#include "ss_thread.h"

#define SS_ACT1_HANDLE_BASE          UINT64_C(0x7FFAB1000000)
#define SS_ACT1_MAX                  4096u
#define SS_NET_MAX_REQ_BODY          (16u * 1024u * 1024u)
#define SS_NET_MAX_HDR_BYTES         (64u * 1024u)
#define SS_NET_RESP_HDR_CAP          (64u * 1024u)

#define INTERNET_SERVICE_HTTP         3u
#define INTERNET_FLAG_SECURE          0x00800000u
#define INTERNET_FLAG_NO_CACHE_WRITE  0x04000000u

#define ERR_INVALID_HANDLE            6u
#define ERR_NOT_ENOUGH_MEMORY         8u
#define ERR_INVALID_PARAMETER         87u
#define ERR_INSUFFICIENT_BUFFER       122u
#define ERR_NEGATIVE_SEEK              131u
#define ERR_INTERNET_INCORRECT_HANDLE_TYPE 12018u
#define ERR_INTERNET_TIMEOUT          12002u
#define ERR_INTERNET_NAME_NOT_RES     12007u
#define ERR_INTERNET_INCORRECT_STATE  12019u
#define ERR_INTERNET_CANNOT_CONNECT   12029u
#define ERR_HTTP_HEADER_NOT_FOUND     12150u

#define HTTP_QUERY_CONTENT_TYPE       1u
#define HTTP_QUERY_CONTENT_LENGTH     5u
#define HTTP_QUERY_DATE               9u
#define HTTP_QUERY_LAST_MODIFIED      11u
#define HTTP_QUERY_STATUS_CODE        19u
#define HTTP_QUERY_STATUS_TEXT        20u
#define HTTP_QUERY_RAW_HEADERS        21u
#define HTTP_QUERY_RAW_HEADERS_CRLF   22u
#define HTTP_QUERY_LOCATION           33u
#define HTTP_QUERY_SERVER             37u
#define HTTP_QUERY_SET_COOKIE         43u
#define HTTP_QUERY_CONTENT_DISP       47u
#define HTTP_QUERY_CACHE_CONTROL      49u
#define HTTP_QUERY_ETAG               54u
#define HTTP_QUERY_CUSTOM             65535u

#define HTTP_QUERY_FLAG_NUMBER        0x20000000u
#define HTTP_QUERY_FLAG_SYSTEMTIME    0x40000000u

/* Non-blocking JS host imports (app/src/engine/wasm-runtime.ts & pthread-worker.ts). */
extern int ss_js_http_start(const char *method, uint32_t method_len,
                             const char *url, uint32_t url_len,
                             const char *headers, uint32_t headers_len,
                             const uint8_t *body, uint32_t body_len);
extern int ss_js_http_poll(int handle, uint32_t *status_out, uint32_t *body_len_out,
                            char *hdr_buf, uint32_t hdr_cap, uint32_t *hdr_len_out);
extern int ss_js_http_read(int handle, uint32_t offset, uint8_t *dst, uint32_t cap);
extern void ss_js_http_close(int handle);

extern double ss_tp_now(void) __attribute__((weak));
extern int ss_tp_wait(double ms) __attribute__((weak));
extern const char *ss_inet_session_user_agent(uint64_t h) __attribute__((weak));
extern uint32_t ss_inet_session_recv_timeout(uint64_t h) __attribute__((weak));

typedef enum {
    REQ_OPEN = 0,
    REQ_WRITING = 1,
    REQ_DONE = 2,
    REQ_FAILED = 3
} req_state;

typedef struct {
    int live;
    int kind; /* 1 = connection, 2 = request */
    uint64_t handle;
    uint64_t session;
    int parent; /* connection slot for kind==2 (or -1 for InternetOpenUrlW) */
    char host[256];
    unsigned port;
    char verb[24];
    char *url;
    uint32_t flags;
    char *req_headers;
    size_t req_headers_len;
    size_t req_headers_cap;
    uint8_t *req_body;
    size_t req_body_len;
    size_t req_body_cap;
    req_state state;
    int js_handle;
    uint32_t resp_status;
    uint32_t resp_body_len;
    uint64_t read_pos;
    int eof_read;
    char *resp_headers;
    uint32_t resp_headers_len;
    uint32_t last_err;
} act1_ent;

static act1_ent *ent;
static unsigned ent_cap, seq_n;
static uint64_t handle_seq;

static void ent_free_fields(act1_ent *e)
{
    if (e->js_handle > 0) {
        ss_js_http_close(e->js_handle);
        e->js_handle = 0;
    }
    free(e->url);
    free(e->req_headers);
    free(e->req_body);
    free(e->resp_headers);
    memset(e, 0, sizeof *e);
}

static int ent_alloc(void)
{
    unsigned i;

    for (i = 0; i < ent_cap; i++) {
        if (!ent[i].live) return (int)i;
    }
    if (ent_cap >= SS_ACT1_MAX) return -1;
    {
        unsigned nc = ent_cap ? ent_cap * 2u : 64u;
        act1_ent *p;

        if (nc > SS_ACT1_MAX) nc = SS_ACT1_MAX;
        p = realloc(ent, nc * sizeof *ent);
        if (!p) return -1;
        memset(p + ent_cap, 0, (nc - ent_cap) * sizeof *ent);
        i = ent_cap;
        ent = p;
        ent_cap = nc;
    }
    return (int)i;
}

static int slot_of(uint64_t h, int kind)
{
    unsigned i;

    if (h <= SS_ACT1_HANDLE_BASE || (h - SS_ACT1_HANDLE_BASE) % 4u != 0u) return -1;
    for (i = 0; i < ent_cap; i++) {
        if (ent[i].live && ent[i].handle == h && (kind == 0 || ent[i].kind == kind)) return (int)i;
    }
    return -1;
}

/* Convert guest UTF-16LE string to freshly allocated UTF-8 (max_units=0xFFFFFFFF reads until NUL). */
static char *utf16_to_utf8_alloc(uint64_t p, uint32_t max_units, size_t *out_len)
{
    size_t units = 0, cap = 64, len = 0;
    char *out;

    if (out_len) *out_len = 0;
    if (p == 0) return NULL;
    while (units < 65536u && (max_units == 0xFFFFFFFFu || units < max_units)) {
        uint16_t c = (uint16_t)ss_ld(p + 2u * units, 2);
        if (c == 0 && max_units == 0xFFFFFFFFu) break;
        units++;
    }
    cap = units * 3u + 1u;
    out = malloc(cap);
    if (!out) return NULL;
    for (size_t i = 0; i < units; i++) {
        uint32_t cp = (uint16_t)ss_ld(p + 2u * i, 2);
        if (cp >= 0xD800u && cp <= 0xDBFFu && i + 1u < units) {
            uint32_t lo = (uint16_t)ss_ld(p + 2u * (i + 1u), 2);
            if (lo >= 0xDC00u && lo <= 0xDFFFu) {
                cp = 0x10000u + (((cp - 0xD800u) << 10) | (lo - 0xDC00u));
                i++;
            }
        }
        if (cp < 0x80u) {
            out[len++] = (char)cp;
        } else if (cp < 0x800u) {
            out[len++] = (char)(0xC0u | (cp >> 6));
            out[len++] = (char)(0x80u | (cp & 0x3Fu));
        } else if (cp < 0x10000u) {
            out[len++] = (char)(0xE0u | (cp >> 12));
            out[len++] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
            out[len++] = (char)(0x80u | (cp & 0x3Fu));
        } else {
            out[len++] = (char)(0xF0u | (cp >> 18));
            out[len++] = (char)(0x80u | ((cp >> 12) & 0x3Fu));
            out[len++] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
            out[len++] = (char)(0x80u | (cp & 0x3Fu));
        }
    }
    out[len] = 0;
    if (out_len) *out_len = len;
    return out;
}

static int buf_append(char **buf, size_t *len, size_t *cap, const char *src, size_t n, size_t max_bytes)
{
    if (n == 0) return 1;
    if (*len > max_bytes || n > max_bytes - *len) return 0;
    if (*len + n + 1u > *cap) {
        size_t nc = *cap ? *cap * 2u : 256u;
        char *p;

        while (nc < *len + n + 1u) nc *= 2u;
        if (nc > max_bytes + 1u) nc = max_bytes + 1u;
        p = realloc(*buf, nc);
        if (!p) return 0;
        *buf = p;
        *cap = nc;
    }
    memcpy(*buf + *len, src, n);
    *len += n;
    (*buf)[*len] = 0;
    return 1;
}

static int body_append(act1_ent *e, const uint8_t *src, size_t n)
{
    if (n == 0) return 1;
    if (e->req_body_len > SS_NET_MAX_REQ_BODY || n > SS_NET_MAX_REQ_BODY - e->req_body_len) return 0;
    if (e->req_body_len + n > e->req_body_cap) {
        size_t nc = e->req_body_cap ? e->req_body_cap * 2u : 1024u;
        uint8_t *p;

        while (nc < e->req_body_len + n) nc *= 2u;
        if (nc > SS_NET_MAX_REQ_BODY) nc = SS_NET_MAX_REQ_BODY;
        p = realloc(e->req_body, nc);
        if (!p) return 0;
        e->req_body = p;
        e->req_body_cap = nc;
    }
    memcpy(e->req_body + e->req_body_len, src, n);
    e->req_body_len += n;
    return 1;
}

static void redact_url(char *out, size_t cap, const char *url)
{
    const char *q;
    size_t n;

    if (!url || cap == 0) {
        if (cap > 0) out[0] = 0;
        return;
    }
    q = url + strcspn(url, "?#");
    n = (size_t)(q - url);
    if (n >= cap) n = cap - 1u;
    memcpy(out, url, n);
    out[n] = 0;
    if (*q == '?' && n + 16u < cap) {
        int w = snprintf(out + n, cap - n, "?<%zu>", strlen(q + 1));
        if (w > 0 && (size_t)w < cap - n) n += (size_t)w;
        else n = cap - 1u;
        out[n] = 0;
    }
}

static void note(const char *api, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static void note(const char *api, const char *fmt, ...)
{
    va_list ap;

    fprintf(stderr, "fle: act1-net\t#%u\t%s\t", ++seq_n, api);
    va_start(ap, fmt);
    vfprintf(stderr, fmt, ap);
    va_end(ap);
    fputc('\n', stderr);
}

static void append_header_block(act1_ent *e, const char *hdrs, size_t len)
{
    if (!hdrs || len == 0) return;
    (void)buf_append(&e->req_headers, &e->req_headers_len, &e->req_headers_cap, hdrs, len, SS_NET_MAX_HDR_BYTES);
    if (e->req_headers_len >= 1 && e->req_headers[e->req_headers_len - 1] != '\n') {
        (void)buf_append(&e->req_headers, &e->req_headers_len, &e->req_headers_cap, "\r\n", 2u, SS_NET_MAX_HDR_BYTES);
    }
}

static void maybe_add_user_agent(act1_ent *e)
{
    const char *ua;
    char line[300];
    int n;

    if (!ss_inet_session_user_agent || e->session == 0) return;
    ua = ss_inet_session_user_agent(e->session);
    if (!ua || !ua[0]) return;
    if (e->req_headers && (strstr(e->req_headers, "User-Agent:") || strstr(e->req_headers, "user-agent:"))) return;
    n = snprintf(line, sizeof line, "User-Agent: %s\r\n", ua);
    if (n > 0) append_header_block(e, line, (size_t)n < sizeof line ? (size_t)n : sizeof line - 1u);
}

/* Executes the HTTP transaction over env.ss_js_http_* and waits cooperatively until DONE / ERROR / timeout. */
static int execute_request(const char *api, act1_ent *e)
{
    uint32_t timeout_ms = 15000u;
    double t0 = ss_tp_now ? ss_tp_now() : 0.0;
    unsigned polls = 0;
    char red[260];

    if (e->state == REQ_DONE) return 1;
    if (e->state == REQ_FAILED) {
        ss_set_last_error(e->last_err ? e->last_err : ERR_INTERNET_CANNOT_CONNECT);
        return 0;
    }
    if (!e->url || !e->url[0]) {
        e->state = REQ_FAILED;
        e->last_err = ERR_INVALID_PARAMETER;
        ss_set_last_error(e->last_err);
        return 0;
    }
    maybe_add_user_agent(e);
    if (ss_inet_session_recv_timeout && e->session != 0) {
        timeout_ms = ss_inet_session_recv_timeout(e->session);
        if (timeout_ms < 1000u) timeout_ms = 1000u;
        if (timeout_ms > 120000u) timeout_ms = 120000u;
    }

    e->js_handle = ss_js_http_start(
        e->verb, (uint32_t)strlen(e->verb),
        e->url, (uint32_t)strlen(e->url),
        e->req_headers ? e->req_headers : "", (uint32_t)e->req_headers_len,
        e->req_body, (uint32_t)e->req_body_len);
    if (e->js_handle <= 0) {
        e->state = REQ_FAILED;
        e->last_err = ERR_INTERNET_CANNOT_CONNECT;
        ss_set_last_error(e->last_err);
        redact_url(red, sizeof red, e->url);
        note(api, "url=%s\tverb=%s\t-> start failed (%u)", red, e->verb, (unsigned)e->last_err);
        return 0;
    }

    if (!e->resp_headers) {
        e->resp_headers = malloc(SS_NET_RESP_HDR_CAP);
        if (!e->resp_headers) {
            e->state = REQ_FAILED;
            e->last_err = ERR_NOT_ENOUGH_MEMORY;
            ss_set_last_error(e->last_err);
            return 0;
        }
    }

    for (;;) {
        uint32_t status = 0, blen = 0, hlen = 0;
        int rc = ss_js_http_poll(e->js_handle, &status, &blen, e->resp_headers, SS_NET_RESP_HDR_CAP - 1u, &hlen);

        if (rc == 1) {
            e->resp_status = status;
            e->resp_body_len = blen;
            e->resp_headers_len = hlen < SS_NET_RESP_HDR_CAP ? hlen : SS_NET_RESP_HDR_CAP - 1u;
            e->resp_headers[e->resp_headers_len] = 0;
            e->read_pos = 0;
            e->eof_read = 0;
            e->state = REQ_DONE;
            redact_url(red, sizeof red, e->url);
            note(api, "url=%s\tverb=%s\t-> HTTP %u (%u bytes)", red, e->verb, (unsigned)status, (unsigned)blen);
            return 1;
        }
        if (rc < 0) {
            e->state = REQ_FAILED;
            e->last_err = (rc == -2) ? ERR_INTERNET_NAME_NOT_RES : (rc == -3) ? ERR_INTERNET_TIMEOUT : ERR_INTERNET_CANNOT_CONNECT;
            ss_set_last_error(e->last_err);
            redact_url(red, sizeof red, e->url);
            note(api, "url=%s\tverb=%s\t-> error %u", red, e->verb, (unsigned)e->last_err);
            return 0;
        }
        polls++;
        if (ss_tp_now) {
            if (ss_tp_now() - t0 > (double)timeout_ms) {
                e->state = REQ_FAILED;
                e->last_err = ERR_INTERNET_TIMEOUT;
                ss_set_last_error(e->last_err);
                return 0;
            }
        } else if (polls > 2000u) {
            e->state = REQ_FAILED;
            e->last_err = ERR_INTERNET_TIMEOUT;
            ss_set_last_error(e->last_err);
            return 0;
        }
        /* Yield cooperatively so main UI / 120 FPS rendering / audio never stall; also pump JS event loop via ss_tp_wait. */
        if (ss_thread_sleep && ss_thread_count && ss_thread_count() >= 2u && ss_thread_current && ss_thread_current() != 0u) {
            double before = ss_tp_now ? ss_tp_now() : 0.0;
            ss_thread_sleep(api, 10u);
            if (ss_tp_wait && ss_tp_now && (ss_tp_now() - before) < 0.5) (void)ss_tp_wait(4.0);
        } else if (ss_tp_wait) {
            (void)ss_tp_wait(4.0);
        } else if (ss_thread_sleep) {
            ss_thread_sleep(api, 5u);
        }
    }
}

/* Called by ss_wininet.c!InternetOpenUrlW. */
uint64_t ss_act1_open_url(uint64_t session, uint64_t url_w, uint64_t headers_w, uint32_t headers_len, uint32_t flags)
{
    int slot = ent_alloc();
    act1_ent *e;
    char *u8;
    size_t u8len = 0;

    if (slot < 0) {
        ss_set_last_error(ERR_NOT_ENOUGH_MEMORY);
        return 0;
    }
    u8 = utf16_to_utf8_alloc(url_w, 0xFFFFFFFFu, &u8len);
    if (!u8 || u8len == 0) {
        free(u8);
        ss_set_last_error(ERR_INVALID_PARAMETER);
        return 0;
    }
    e = &ent[slot];
    memset(e, 0, sizeof *e);
    e->live = 1;
    e->kind = 2;
    e->session = session;
    e->parent = -1;
    e->flags = flags;
    snprintf(e->verb, sizeof e->verb, "GET");
    e->url = u8;
    e->handle = SS_ACT1_HANDLE_BASE + 4u * (++handle_seq);
    if (headers_w != 0 && headers_len != 0u) {
        size_t hlen = 0;
        char *h8 = utf16_to_utf8_alloc(headers_w, headers_len, &hlen);
        if (h8) {
            append_header_block(e, h8, hlen);
            free(h8);
        }
    }
    if (!execute_request("InternetOpenUrlW", e)) {
        ent_free_fields(e);
        return 0;
    }
    return e->handle;
}

int ss_act1_handle_live(uint64_t h)
{
    return slot_of(h, 0) >= 0;
}

/* wininet!InternetConnectW: HINTERNET f(HINTERNET rcx, LPCWSTR lpszServerName rdx, INTERNET_PORT nServerPort r8w, LPCWSTR lpszUserName r9, LPCWSTR lpszPassword [5], DWORD dwService [6], DWORD dwFlags [7], DWORD_PTR dwContext [8]). */
void ss_imp_InternetConnectW(void)
{
    static const char api[] = "InternetConnectW";
    uint32_t service = (uint32_t)ss_arg(6);
    int slot;
    act1_ent *e;
    char *host;

    if (!ss_inet_session_live(R[1]) || R[2] == 0 || service != INTERNET_SERVICE_HTTP) {
        ss_set_last_error(ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    slot = ent_alloc();
    if (slot < 0) {
        ss_set_last_error(ERR_NOT_ENOUGH_MEMORY);
        R[0] = 0;
        return;
    }
    host = utf16_to_utf8_alloc(R[2], 0xFFFFFFFFu, NULL);
    if (!host) {
        ss_set_last_error(ERR_NOT_ENOUGH_MEMORY);
        R[0] = 0;
        return;
    }
    e = &ent[slot];
    memset(e, 0, sizeof *e);
    e->live = 1;
    e->kind = 1;
    e->session = R[1];
    e->parent = -1;
    snprintf(e->host, sizeof e->host, "%s", host);
    free(host);
    e->port = (unsigned)(R[8] & 0xFFFFu);
    e->handle = SS_ACT1_HANDLE_BASE + 4u * (++handle_seq);
    R[0] = e->handle;
    note(api, "host=%s\tport=%u\t-> handle %#llx", e->host, e->port, (unsigned long long)R[0]);
}

/* wininet!HttpOpenRequestW: HINTERNET f(HINTERNET rcx, LPCWSTR lpszVerb rdx, LPCWSTR lpszObjectName r8, LPCWSTR lpszVersion r9, LPCWSTR lpszReferrer [5], LPCWSTR *lplpszAcceptTypes [6], DWORD dwFlags [7], DWORD_PTR dwContext [8]). */
void ss_imp_HttpOpenRequestW(void)
{
    static const char api[] = "HttpOpenRequestW";
    int c = slot_of(R[1], 1);
    uint32_t flags = (uint32_t)ss_arg(7);
    int slot;
    act1_ent *e;
    char *verb = NULL, *obj = NULL;
    const char *scheme;
    size_t ucap;
    char *full_url;
    char red[260];

    if (c < 0 || R[8] == 0) {
        ss_set_last_error(c < 0 ? ERR_INVALID_HANDLE : ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    slot = ent_alloc();
    if (slot < 0) {
        ss_set_last_error(ERR_NOT_ENOUGH_MEMORY);
        R[0] = 0;
        return;
    }
    if (R[2] != 0) verb = utf16_to_utf8_alloc(R[2], 0xFFFFFFFFu, NULL);
    obj = utf16_to_utf8_alloc(R[8], 0xFFFFFFFFu, NULL);
    if (!obj) {
        free(verb);
        ss_set_last_error(ERR_NOT_ENOUGH_MEMORY);
        R[0] = 0;
        return;
    }
    scheme = ((flags & INTERNET_FLAG_SECURE) != 0u || ent[c].port != 80u) ? "https" : "http";
    ucap = strlen(scheme) + 3u + strlen(ent[c].host) + 12u + strlen(obj) + 2u;
    full_url = malloc(ucap);
    if (!full_url) {
        free(verb);
        free(obj);
        ss_set_last_error(ERR_NOT_ENOUGH_MEMORY);
        R[0] = 0;
        return;
    }
    if (ent[c].port != 0u && ent[c].port != 80u && ent[c].port != 443u) {
        snprintf(full_url, ucap, "%s://%s:%u%s%s", scheme, ent[c].host, ent[c].port, obj[0] == '/' ? "" : "/", obj);
    } else {
        snprintf(full_url, ucap, "%s://%s%s%s", scheme, ent[c].host, obj[0] == '/' ? "" : "/", obj);
    }

    e = &ent[slot];
    memset(e, 0, sizeof *e);
    e->live = 1;
    e->kind = 2;
    e->session = ent[c].session;
    e->parent = c;
    memcpy(e->host, ent[c].host, sizeof e->host);
    e->host[sizeof e->host - 1u] = 0;
    e->port = ent[c].port;
    e->flags = flags;
    snprintf(e->verb, sizeof e->verb, "%s", (verb && verb[0]) ? verb : "GET");
    e->url = full_url;
    e->handle = SS_ACT1_HANDLE_BASE + 4u * (++handle_seq);
    free(verb);
    free(obj);

    redact_url(red, sizeof red, e->url);
    R[0] = e->handle;
    note(api, "url=%s\tverb=%s\t-> handle %#llx", red, e->verb, (unsigned long long)R[0]);
}

/* wininet!HttpAddRequestHeadersW: BOOL f(HINTERNET rcx, LPCWSTR lpszHeaders rdx, DWORD dwHeadersLength r8d, DWORD dwModifiers r9d). */
void ss_imp_HttpAddRequestHeadersW(void)
{
    int r = slot_of(R[1], 2);
    uint32_t len = (uint32_t)R[8];
    size_t hlen = 0;
    char *h8;

    if (r < 0 || R[2] == 0) {
        ss_set_last_error(r < 0 ? ERR_INVALID_HANDLE : ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    h8 = utf16_to_utf8_alloc(R[2], len, &hlen);
    if (!h8) {
        ss_set_last_error(ERR_NOT_ENOUGH_MEMORY);
        R[0] = 0;
        return;
    }
    append_header_block(&ent[r], h8, hlen);
    free(h8);
    R[0] = 1;
}

/* wininet!HttpSendRequestExW: BOOL f(HINTERNET rcx, LPINTERNET_BUFFERSW lpBuffersIn rdx, LPINTERNET_BUFFERSW lpBuffersOut r8, DWORD dwFlags r9d, DWORD_PTR dwContext [5]). */
void ss_imp_HttpSendRequestExW(void)
{
    int r = slot_of(R[1], 2);
    uint64_t pbuf = R[2];

    if (r < 0) {
        ss_set_last_error(ERR_INVALID_HANDLE);
        R[0] = 0;
        return;
    }
    if (pbuf != 0) {
        uint64_t lpsz_hdr = ss_ld(pbuf + 16u, 8);
        uint32_t hdr_len = (uint32_t)ss_ld(pbuf + 24u, 4);
        uint64_t lpv_buf = ss_ld(pbuf + 32u, 8);
        uint32_t buf_len = (uint32_t)ss_ld(pbuf + 40u, 4);

        if (lpsz_hdr != 0 && hdr_len != 0u) {
            size_t hlen = 0;
            char *h8 = utf16_to_utf8_alloc(lpsz_hdr, hdr_len, &hlen);
            if (h8) {
                append_header_block(&ent[r], h8, hlen);
                free(h8);
            }
        }
        if (lpv_buf != 0 && buf_len > 0u) {
            if (!body_append(&ent[r], (const uint8_t *)ss_addr(lpv_buf, buf_len, 0), buf_len)) {
                ss_set_last_error(ERR_NOT_ENOUGH_MEMORY);
                R[0] = 0;
                return;
            }
        }
    }
    ent[r].state = REQ_WRITING;
    R[0] = 1;
}

/* wininet!InternetWriteFile: BOOL f(HINTERNET rcx, LPCVOID lpBuffer rdx, DWORD dwNumberOfBytesToWrite r8d, LPDWORD lpdwNumberOfBytesWritten r9). */
void ss_imp_InternetWriteFile(void)
{
    int r = slot_of(R[1], 2);
    uint64_t buf = R[2], pwritten = R[9];
    uint32_t n = (uint32_t)R[8];

    if (r < 0 || ent[r].state != REQ_WRITING) {
        if (pwritten != 0) ss_st(pwritten, 4, 0);
        ss_set_last_error(r < 0 ? ERR_INVALID_HANDLE : ERR_INTERNET_INCORRECT_STATE);
        R[0] = 0;
        return;
    }
    if (n > 0u && buf == 0) {
        if (pwritten != 0) ss_st(pwritten, 4, 0);
        ss_set_last_error(ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (n > 0u && !body_append(&ent[r], (const uint8_t *)ss_addr(buf, n, 0), n)) {
        if (pwritten != 0) ss_st(pwritten, 4, 0);
        ss_set_last_error(ERR_NOT_ENOUGH_MEMORY);
        R[0] = 0;
        return;
    }
    if (pwritten != 0) ss_st(pwritten, 4, n);
    R[0] = 1;
}

/* wininet!HttpEndRequestW: BOOL f(HINTERNET rcx, LPINTERNET_BUFFERSW lpBuffersOut rdx, DWORD dwFlags r8d, DWORD_PTR dwContext r9). */
void ss_imp_HttpEndRequestW(void)
{
    int r = slot_of(R[1], 2);

    if (r < 0) {
        ss_set_last_error(ERR_INVALID_HANDLE);
        R[0] = 0;
        return;
    }
    R[0] = execute_request("HttpEndRequestW", &ent[r]) ? 1u : 0u;
}

static int ci_eq_n(const char *a, const char *b, size_t n)
{
    for (size_t i = 0; i < n; i++) {
        if (tolower((unsigned char)a[i]) != tolower((unsigned char)b[i])) return 0;
    }
    return 1;
}

static int find_resp_header(const act1_ent *e, const char *name, char *out, size_t cap)
{
    const char *p = e->resp_headers;
    size_t nlen = strlen(name);

    if (!p) return 0;
    while (*p) {
        const char *eol = strstr(p, "\r\n");
        size_t linelen = eol ? (size_t)(eol - p) : strlen(p);
        const char *colon = memchr(p, ':', linelen);

        if (colon && (size_t)(colon - p) == nlen && ci_eq_n(p, name, nlen)) {
            const char *v = colon + 1;
            size_t vlen = linelen - (size_t)(v - p);
            while (vlen > 0 && (*v == ' ' || *v == '\t')) {
                v++;
                vlen--;
            }
            if (vlen >= cap) vlen = cap - 1u;
            memcpy(out, v, vlen);
            out[vlen] = 0;
            return 1;
        }
        if (!eol) break;
        p = eol + 2;
    }
    return 0;
}

static const char *header_name_for_level(uint32_t level)
{
    switch (level) {
    case HTTP_QUERY_CONTENT_TYPE:    return "content-type";
    case HTTP_QUERY_CONTENT_LENGTH:  return "content-length";
    case HTTP_QUERY_DATE:            return "date";
    case HTTP_QUERY_LAST_MODIFIED:   return "last-modified";
    case HTTP_QUERY_LOCATION:        return "location";
    case HTTP_QUERY_SERVER:          return "server";
    case HTTP_QUERY_SET_COOKIE:      return "set-cookie";
    case HTTP_QUERY_CONTENT_DISP:    return "content-disposition";
    case HTTP_QUERY_CACHE_CONTROL:   return "cache-control";
    case HTTP_QUERY_ETAG:            return "etag";
    default:                         return NULL;
    }
}

static void query_info_impl(const char *api, int wide)
{
    int r = slot_of(R[1], 2);
    uint32_t raw_level = (uint32_t)R[2];
    uint32_t level = raw_level & 0xFFFFu;
    int as_num = (raw_level & HTTP_QUERY_FLAG_NUMBER) != 0u;
    uint64_t pbuf = R[8], plen = R[9];
    uint32_t cap;
    char val[4096];
    size_t vlen = 0;

    if (r < 0 || plen == 0) {
        ss_set_last_error(r < 0 ? ERR_INVALID_HANDLE : ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    if (ent[r].state == REQ_WRITING || ent[r].state == REQ_OPEN) {
        if (!execute_request(api, &ent[r])) {
            R[0] = 0;
            return;
        }
    }
    if (ent[r].state != REQ_DONE) {
        ss_set_last_error(ERR_INTERNET_INCORRECT_STATE);
        R[0] = 0;
        return;
    }
    cap = (uint32_t)ss_ld(plen, 4);

    if (as_num) {
        uint32_t num = 0;
        if (level == HTTP_QUERY_STATUS_CODE) {
            num = ent[r].resp_status;
        } else if (level == HTTP_QUERY_CONTENT_LENGTH) {
            num = ent[r].resp_body_len;
        } else {
            const char *hname = header_name_for_level(level);
            if (!hname || !find_resp_header(&ent[r], hname, val, sizeof val)) {
                ss_set_last_error(ERR_HTTP_HEADER_NOT_FOUND);
                R[0] = 0;
                return;
            }
            num = (uint32_t)strtoul(val, NULL, 10);
        }
        if (pbuf == 0 || cap < 4u) {
            ss_st(plen, 4, 4u);
            ss_set_last_error(ERR_INSUFFICIENT_BUFFER);
            R[0] = 0;
            return;
        }
        ss_st(pbuf, 4, num);
        ss_st(plen, 4, 4u);
        R[0] = 1;
        return;
    }

    if (level == HTTP_QUERY_STATUS_CODE) {
        snprintf(val, sizeof val, "%u", (unsigned)ent[r].resp_status);
        vlen = strlen(val);
    } else if (level == HTTP_QUERY_STATUS_TEXT) {
        snprintf(val, sizeof val, "%s", ent[r].resp_status >= 200u && ent[r].resp_status < 300u ? "OK" : "Error");
        vlen = strlen(val);
    } else if (level == HTTP_QUERY_CONTENT_LENGTH) {
        snprintf(val, sizeof val, "%u", (unsigned)ent[r].resp_body_len);
        vlen = strlen(val);
    } else if (level == HTTP_QUERY_RAW_HEADERS_CRLF || level == HTTP_QUERY_RAW_HEADERS) {
        int n = snprintf(val, sizeof val, "HTTP/1.1 %u OK\r\n%s\r\n", (unsigned)ent[r].resp_status, ent[r].resp_headers ? ent[r].resp_headers : "");
        vlen = n > 0 ? ((size_t)n < sizeof val ? (size_t)n : sizeof val - 1u) : 0u;
        if (level == HTTP_QUERY_RAW_HEADERS) {
            /* Replace \r\n with NUL separators + double-NUL terminator */
            size_t wi = 0;
            for (size_t ri = 0; ri < vlen; ri++) {
                if (val[ri] == '\r' && ri + 1u < vlen && val[ri + 1u] == '\n') {
                    val[wi++] = '\0';
                    ri++;
                } else {
                    val[wi++] = val[ri];
                }
            }
            val[wi] = '\0';
            vlen = wi;
        }
    } else if (level == HTTP_QUERY_CUSTOM) {
        char *cname = NULL;
        if (pbuf == 0 || cap == 0u) {
            ss_set_last_error(ERR_INVALID_PARAMETER);
            R[0] = 0;
            return;
        }
        if (wide) {
            cname = utf16_to_utf8_alloc(pbuf, cap / 2u, NULL);
        } else {
            size_t cl = 0;
            while (cl < cap && (uint8_t)ss_ld(pbuf + cl, 1) != 0) cl++;
            cname = malloc(cl + 1u);
            if (cname) {
                for (size_t i = 0; i < cl; i++) cname[i] = (char)ss_ld(pbuf + i, 1);
                cname[cl] = 0;
            }
        }
        if (!cname || !find_resp_header(&ent[r], cname, val, sizeof val)) {
            free(cname);
            ss_set_last_error(ERR_HTTP_HEADER_NOT_FOUND);
            R[0] = 0;
            return;
        }
        free(cname);
        vlen = strlen(val);
    } else {
        const char *hname = header_name_for_level(level);
        if (!hname || !find_resp_header(&ent[r], hname, val, sizeof val)) {
            ss_set_last_error(ERR_HTTP_HEADER_NOT_FOUND);
            R[0] = 0;
            return;
        }
        vlen = strlen(val);
    }

    if (wide) {
        uint32_t need_bytes = (uint32_t)((vlen + 1u) * 2u);
        if (pbuf == 0 || cap < need_bytes) {
            ss_st(plen, 4, need_bytes);
            ss_set_last_error(ERR_INSUFFICIENT_BUFFER);
            R[0] = 0;
            return;
        }
        for (size_t i = 0; i < vlen; i++) ss_st(pbuf + 2u * i, 2, (uint8_t)val[i]);
        ss_st(pbuf + 2u * vlen, 2, 0);
        ss_st(plen, 4, (uint32_t)(vlen * 2u));
    } else {
        uint32_t need_bytes = (uint32_t)(vlen + 1u);
        if (pbuf == 0 || cap < need_bytes) {
            ss_st(plen, 4, need_bytes);
            ss_set_last_error(ERR_INSUFFICIENT_BUFFER);
            R[0] = 0;
            return;
        }
        if (vlen > 0u) memcpy((void *)ss_addr(pbuf, vlen, 1), val, vlen);
        ss_st(pbuf + vlen, 1, 0);
        ss_st(plen, 4, (uint32_t)vlen);
    }
    R[0] = 1;
}

/* wininet!HttpQueryInfoW / HttpQueryInfoA: BOOL f(HINTERNET rcx, DWORD dwInfoLevel edx, LPVOID lpBuffer r8, LPDWORD lpdwBufferLength r9, LPDWORD lpdwIndex [5]). */
void ss_imp_HttpQueryInfoW(void) { query_info_impl("HttpQueryInfoW", 1); }
void ss_imp_HttpQueryInfoA(void) { query_info_impl("HttpQueryInfoA", 0); }

/* wininet!InternetReadFile: BOOL f(HINTERNET rcx, LPVOID lpBuffer rdx, DWORD dwNumberOfBytesToRead r8d, LPDWORD lpdwNumberOfBytesRead r9). */
void ss_imp_InternetReadFile(void)
{
    static const char api[] = "InternetReadFile";
    int r = slot_of(R[1], 2);
    uint64_t pbuf = R[2], pread = R[9];
    uint32_t want = (uint32_t)R[8];
    uint32_t avail, chunk;
    int got;

    if (pread != 0) ss_st(pread, 4, 0);
    if (r < 0) {
        ss_set_last_error(ERR_INVALID_HANDLE);
        R[0] = 0;
        return;
    }
    if (ent[r].state == REQ_WRITING || ent[r].state == REQ_OPEN) {
        if (!execute_request(api, &ent[r])) {
            R[0] = 0;
            return;
        }
    }
    if (ent[r].state != REQ_DONE) {
        ss_set_last_error(ERR_INTERNET_INCORRECT_STATE);
        R[0] = 0;
        return;
    }
    if (ent[r].read_pos >= ent[r].resp_body_len && want != 0u) ent[r].eof_read = 1;
    if (want == 0u || ent[r].read_pos >= ent[r].resp_body_len) {
        R[0] = 1;
        return;
    }
    if (pbuf == 0) {
        ss_set_last_error(ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    avail = ent[r].resp_body_len - (uint32_t)ent[r].read_pos;
    chunk = want < avail ? want : avail;
    got = ss_js_http_read(ent[r].js_handle, (uint32_t)ent[r].read_pos, (uint8_t *)ss_addr(pbuf, chunk, 1), chunk);
    if (got < 0) {
        ss_set_last_error(ERR_INTERNET_CANNOT_CONNECT);
        R[0] = 0;
        return;
    }
    ent[r].read_pos += (uint32_t)got;
    if (pread != 0) ss_st(pread, 4, (uint32_t)got);
    R[0] = 1;
}

/* The browser bridge already holds a complete HTTP body, so a seek can
 * change the cursor without sending another request or opening a connection. */
void ss_imp_InternetSetFilePointer(void)
{
    int r = slot_of(R[1], 2);
    uint64_t high = R[8], base = 0, position;
    uint32_t method = (uint32_t)R[9], low = (uint32_t)R[2];
    uint32_t error = ERR_INVALID_PARAMETER;
    int64_t distance;
    act1_ent *e;

    if (r < 0) {
        error = slot_of(R[1], 0) >= 0 || ss_inet_session_live(R[1])
              ? ERR_INTERNET_INCORRECT_HANDLE_TYPE : ERR_INVALID_HANDLE;
        goto fail;
    }
    if (method > 2u || ss_arg(5) != 0) goto fail;
    e = &ent[r];
    if (e->state != REQ_DONE || e->eof_read || (e->flags & INTERNET_FLAG_NO_CACHE_WRITE) ||
        (strcmp(e->verb, "GET") != 0 && strcmp(e->verb, "HEAD") != 0)) {
        error = ERR_INTERNET_INCORRECT_STATE;
        goto fail;
    }
    if (method == 1u) base = e->read_pos;
    if (method == 2u) base = e->resp_body_len;
    distance = high ? (int64_t)(int32_t)ss_ld(high, 4) * INT64_C(4294967296) + low
                    : (method == 0u ? (int64_t)low : (int64_t)(int32_t)low);
    if (distance < 0) {
        uint64_t magnitude = (uint64_t)(-(distance + 1)) + 1u;
        if (magnitude > base) {
            error = ERR_NEGATIVE_SEEK;
            goto fail;
        }
        position = base - magnitude;
    } else {
        if ((uint64_t)distance > INT64_MAX - base) goto fail;
        position = base + (uint64_t)distance;
    }
    if (!high && position > UINT32_MAX) goto fail;
    if (high) ss_st(high, 4, position >> 32);
    e->read_pos = position;
    R[0] = (uint32_t)position;
    if (R[0] == UINT32_MAX) ss_set_last_error(0);
    return;

fail:
    ss_set_last_error(error);
    R[0] = UINT32_MAX;
}

/* InternetConnectW currently creates HTTP connections only; no FTP handle
 * can be used here. Distinguish live HTTP/session handles from stale ones. */
void ss_imp_FtpOpenFileW(void)
{
    ss_set_last_error(slot_of(R[1], 0) >= 0 || ss_inet_session_live(R[1])
                      ? ERR_INTERNET_INCORRECT_HANDLE_TYPE : ERR_INVALID_HANDLE);
    R[0] = 0;
}

/* wininet!InternetGetLastResponseInfoW: BOOL f(LPDWORD lpdwError rcx, LPWSTR lpszBuffer rdx, LPDWORD lpdwBufferLength r8). */
void ss_imp_InternetGetLastResponseInfoW(void)
{
    if (R[1] == 0 || R[8] == 0) {
        ss_set_last_error(ERR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    ss_st(R[1], 4, 0);
    if (R[2] != 0 && (uint32_t)ss_ld(R[8], 4) >= 1u) ss_st(R[2], 2, 0);
    ss_st(R[8], 4, 0);
    R[0] = 1;
}

void ss_act1_note_open_url(uint64_t url, uint64_t headers, uint32_t flags)
{
    char *u8 = utf16_to_utf8_alloc(url, 0xFFFFFFFFu, NULL);
    char red[260];

    redact_url(red, sizeof red, u8 ? u8 : "");
    free(u8);
    note("InternetOpenUrlW", "url=%s\theaders=%s\tflags=%#x", red, headers ? "given" : "NULL", (unsigned)flags);
}

int ss_act1_close_handle(uint64_t h)
{
    int k = slot_of(h, 0);

    if (k < 0) return 0;
    ent_free_fields(&ent[k]);
    return 1;
}
