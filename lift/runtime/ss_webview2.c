/* The WebView2 loader of the virtual machine (Issue #1355, the first step of the Browser panel: a record of what FLEngine hands to WebView2).
 *
 * FLEngine's Browser panel is a TEdgeBrowser, Delphi's wrapper of WebView2. The wrapper loads WebView2Loader.dll with LoadLibraryW and takes
 * CreateCoreWebView2EnvironmentWithOptions from it by GetProcAddress. The module webview2loader.dll is a virtual module (ss_modules.c, N = 42), and its
 * four exports are rows of the response table (ss_imports.c's TABLE). This file answers them, and the COM interfaces that the wrapper calls:
 * ICoreWebView2Environment, ICoreWebView2Controller, ICoreWebView2 with its ICoreWebView2Settings, and the event arguments of the four events that a navigation
 * fires (NavigationStarting, SourceChanged, ContentLoading, NavigationCompleted). Nothing is drawn: the model answers, and it writes what the guest hands over.
 *
 * Each call of a modelled method writes one line to the engine's stderr: `webview2: <method> (<interface>) <arguments>`. The arguments are the URL, the HTML
 * (its length in UTF-16 units and its first 300 units), the script, the message, the bounds and the values. After 600 lines the log stops with one line of
 * its own ("fle: webview2 log stops after 600 lines").
 *
 * The vtable slots are pseudo-VAs of a range of their own (SS_WV2_SLOT_BASE + SS_WV2_SLOT_STEP * slot, S-wv2-slot-range, as ss_dsound.c's). The guest's
 * own `call [reg+disp]` leaves in ss_dispatch_miss, which asks ss_win_try_thunk (ss_win.c), which asks ss_wv2_try_slot. The slot order is the order of the
 * WebView2 interfaces as the go-webview2 package's vtables give it (ICoreWebView2, ICoreWebView2Controller, ICoreWebView2Environment, ICoreWebView2Settings,
 * and their IDL order, which those vtables follow). A completion handler is called at once, by the call that asks for it (ss_call_guest): the model has no
 * message loop of its own (CHOICE S-wv2-sync).
 *
 * The first navigation is about:blank, made when the controller is ready: after the controller's completed handler has returned, the four events of a navigation
 * (NavigationStarting, SourceChanged, ContentLoading, NavigationCompleted, in that order: the order the ICoreWebView2 docs give) are called on the handlers the page
 * registered (a handler that is not registered is skipped). The docs do not say that the first about:blank raises them; that is unconfirmed (webview2-calls-1355.md).
 * A Navigate or NavigateToString after that is logged (its URI or HTML) and fires nothing; the page stays as it was (CHOICE, #1355). The reason is the probe of
 * FL's Browser tab (tools/browser-panel/probe-navigate.mjs): the cloud tab navigates to FL's error-offline.html, FL's NavigationStarting handler then calls a
 * window procedure that is a MakeObjectInstance thunk on a page the runtime does not run (decision 0119: not called), and the engine exits. The four events of
 * the first about:blank are fired (their arguments: IsSuccess TRUE, WebErrorStatus 0, NavigationId 1, IsNewDocument TRUE, IsErrorPage FALSE, Cancel FALSE,
 * RequestHeaders with no header: CHOICE). Each fired event is one log line: `webview2: fire <event> (<interface>) <arguments>`.
 * Choices without a source (each is a CHOICE): the runtime version is "131.0.0.0"; ExecuteScript completes with the JSON "null";
 * AddScriptToExecuteOnDocumentCreated completes with the id "1"; the zoom factor reads 1.0; the settings read TRUE and the counts read 0; a method that the
 * model does not answer returns E_NOTIMPL. A QueryInterface for an IID other than IUnknown returns E_NOINTERFACE (the IID is in the log). The objects live as long
 * as the run; the strings are CoTaskMemAlloc blocks (ss_ole.c's task memory) that the guest frees with CoTaskMemFree, as the docs say.
 * The vtables of the request headers and of their iterator follow the go-webview2 package's (wailsapp/go-webview2, pkg/edge); the vtables of the event arguments of
 * NavigationStarting, SourceChanged and ContentLoading follow the IDL order as the author recalls it (unconfirmed: pm-work/findings/webview2-calls-1355.md).
 *
 * Plain C: the guest memory is the only host state the model reads and writes (ss_ld / ss_st). */
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_callback.h"
#include "ss_desk.h"
#include "ss_input.h"
#include "ss_layered.h"
#include "ss_ole.h"
#include "ss_raster.h"
#include "ss_webview2.h"

uint64_t ss_call_guest(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9) __attribute__((weak));
uint64_t ss_call_guest_args(uint64_t va, uint64_t rcx, uint64_t rdx, uint64_t r8, uint64_t r9,
                            const uint64_t *extra, unsigned n_extra) __attribute__((weak));
uint64_t ss_oleaut_bstr_alloc_utf16(const uint16_t *w, uint32_t chars) __attribute__((weak));
void ss_oleaut_bstr_free(uint64_t bstr) __attribute__((weak));
/* Issue #1362 (ss_win.c): the screen position of the client area of a window of the table; 0 when `h` is not a live window */
int ss_win_client_origin(uint64_t h, int32_t *ox, int32_t *oy) __attribute__((weak));
/* Issue #1376 (ss_win.c): the windows painted over window h within [l, r) x [t, b) (screen coordinates), 4 words each into out; weak: a link without ss_win.c has none */
unsigned ss_win_front_rects(uint64_t h, int32_t l, int32_t t, int32_t r, int32_t b, int32_t *out, unsigned cap) __attribute__((weak));
/* Top-level window z-order, layered attributes, and raster surfaces (weak: minimal native unit tests may link without them). */
unsigned ss_win_input_toplevels(uint64_t *handles, unsigned max) __attribute__((weak));
int ss_win_input_view(uint64_t hwnd, ss_win_iview *v) __attribute__((weak));
int ss_layered_query(uint64_t hwnd, ss_layered_info *out) __attribute__((weak));
const ss_rsurf *ss_raster_surface_peek(uint32_t lid) __attribute__((weak));
/* Issue #1483 (ss_win.c): the zero pixels of the client rectangle of window h take the colour rgb in its top-level window's surface; the number given the colour */
uint64_t ss_win_fill_unpainted(uint64_t h, int32_t l, int32_t t, int32_t r, int32_t b, uint32_t rgb) __attribute__((weak));

/* Untruncated bidirectional JS host imports (app/src/engine/wasm-runtime.ts & pthread-worker.ts):
 * op: 1=navigate, 2=nav-html, 3=exec, 4=add-script, 5=post.
 * poll meta_out[3] = { id, kind (1=message, 2=exec-result, 3=new-window), seq }; returns byte length or -1 when empty. */
extern void ss_js_wv2_op(uint32_t id, uint32_t op, uint32_t seq, const char *utf8, uint32_t len);
extern int ss_js_wv2_poll(uint32_t *meta_out, char *buf, uint32_t cap);

#define WV_OP_NAVIGATE    1u
#define WV_OP_NAV_HTML    2u
#define WV_OP_EXEC        3u
#define WV_OP_ADD_SCRIPT  4u
#define WV_OP_POST        5u
#define WV_REPLY_MESSAGE  1u
#define WV_REPLY_EXEC     2u
#define WV_REPLY_NEWWIN   3u
#define WV_REPLY_HOST_SET 4u
#define WV_HOST_OBJ_MAX   16u
#define WV_EXEC_MAX       64u
#define WV_INIT_MAX       64u
#define WV_INIT_ENV       1u
#define WV_INIT_CTRL      2u

#define WV_S_OK           0x00000000u
#define WV_E_NOINTERFACE  0x80004002u
#define WV_E_NOTIMPL      0x80004001u
#define WV_E_INVALIDARG   0x80070057u
#define WV_LOG_MAX        600u
#define WV_HEAD           1024u          /* units of a long text that the log shows */
#define WV_TEXT_MAX       (WV_HEAD * 6 + 16)   /* a unit that is written as \uXXXX takes six characters */
#define WV_SCAN_MAX       (1u << 22)     /* a guest text longer than this is read up to here */
#define WV_SLOTS_MAX      64u
#define WV_CTRL_MAX       32u
#define WV_VERSION        "131.0.0.0"
#define IID_IUNKNOWN      "{00000000-0000-0000-c000-000000000046}"

enum { IF_ENV, IF_CTRL, IF_VIEW, IF_SET, IF_NAVARGS, IF_NAVSTART, IF_SRC, IF_CONTENT, IF_HEADERS, IF_HITER, IF_WEBMSG, IF_NEWWIN, IF_COUNT };
static const char *const iface_name[IF_COUNT] = {
    "ICoreWebView2Environment", "ICoreWebView2Controller", "ICoreWebView2", "ICoreWebView2Settings", "ICoreWebView2NavigationCompletedEventArgs",
    "ICoreWebView2NavigationStartingEventArgs", "ICoreWebView2SourceChangedEventArgs", "ICoreWebView2ContentLoadingEventArgs", "ICoreWebView2HttpRequestHeaders",
    "ICoreWebView2HttpHeadersCollectionIterator", "ICoreWebView2WebMessageReceivedEventArgs", "ICoreWebView2NewWindowRequestedEventArgs",
};

/* the events that the model fires, and the view's slot of each handler */
enum { EV_NAV_STARTING, EV_SOURCE, EV_CONTENT, EV_NAV_DONE, EV_WEBMESSAGE, EV_NEW_WINDOW, EV_COUNT };

/* what a slot does (the arguments are the Microsoft x64 ones: this in R[1], the rest in R[2], R[8], R[9]) */
enum {
    K_QI, K_ADDREF, K_RELEASE,                       /* IUnknown */
    K_NOTIMPL, K_NOP,                                /* E_NOTIMPL / S_OK, the arguments are only logged */
    K_CREATE_CTRL,                                   /* ICoreWebView2Environment::CreateCoreWebView2Controller */
    K_GET_WSTR, K_GET_OBJ, K_GET_VISIBLE, K_PUT_VISIBLE, K_GET_BOOL, K_PUT_BOOL, K_GET_U32, K_GET_U64,
    K_GET_RECT, K_PUT_RECT, K_GET_HWND, K_PUT_HWND, K_NOTIFY_POS, K_CLOSE, K_GET_DBL, K_PUT_DBL, K_GET_URI,
    K_GET_MSG_JSON, K_GET_MSG_STR, K_GET_HANDLED, K_PUT_HANDLED, K_GET_NULL_OBJ,
    K_HDR_VALUE, K_HDR_CONTAINS,                     /* header lookups by name: the name is R[2], the result is written through R[8] */
    K_ADD, K_ADD_EV, K_ADD_SCRIPT, K_REMOVE,         /* event registrations (a token is written; K_ADD_EV keeps the handler: arg is its EV_) and their removal */
    K_NAVIGATE, K_NAV_HTML, K_EXEC, K_POST, K_PUT_TEXT,
    K_ADD_HOST_OBJ, K_REM_HOST_OBJ,
};

struct slot {
    const char *name;     /* the method's name (IDL) */
    unsigned kind;
    unsigned arg;         /* K_GET_BOOL / K_GET_U32 / K_GET_U64: the value; K_GET_OBJ: the interface of the result; K_ADD_EV: the EV_ */
    const char *text;     /* K_GET_WSTR: the text */
};

#define IU { "QueryInterface", K_QI, 0, 0 }, { "AddRef", K_ADDREF, 0, 0 }, { "Release", K_RELEASE, 0, 0 }
#define SB(n) { "get_" n, K_GET_BOOL, 1, 0 }, { "put_" n, K_PUT_BOOL, 0, 0 }

/* ICoreWebView2Environment: IUnknown, then the vtable of WebView2.idl (slots 3..7) */
static const struct slot tab_env[] = {
    IU,
    { "CreateCoreWebView2Controller", K_CREATE_CTRL, 0, 0 },
    { "CreateWebResourceResponse", K_NOTIMPL, 0, 0 },
    { "get_BrowserVersionString", K_GET_WSTR, 0, WV_VERSION },
    { "add_NewBrowserVersionAvailable", K_ADD, 0, 0 },
    { "remove_NewBrowserVersionAvailable", K_REMOVE, 0, 0 },
};

/* ICoreWebView2Controller (slots 3..25) */
static const struct slot tab_ctrl[] = {
    IU,
    { "get_IsVisible", K_GET_VISIBLE, 0, 0 },
    { "put_IsVisible", K_PUT_VISIBLE, 0, 0 },
    { "get_Bounds", K_GET_RECT, 0, 0 },
    { "put_Bounds", K_PUT_RECT, 0, 0 },
    { "get_ZoomFactor", K_GET_DBL, 0, 0 },
    { "put_ZoomFactor", K_PUT_DBL, 0, 0 },
    { "add_ZoomFactorChanged", K_ADD, 0, 0 },
    { "remove_ZoomFactorChanged", K_REMOVE, 0, 0 },
    { "SetBoundsAndZoomFactor", K_NOP, 0, 0 },
    { "MoveFocus", K_NOP, 0, 0 },
    { "add_MoveFocusRequested", K_ADD, 0, 0 },
    { "remove_MoveFocusRequested", K_REMOVE, 0, 0 },
    { "add_GotFocus", K_ADD, 0, 0 },
    { "remove_GotFocus", K_REMOVE, 0, 0 },
    { "add_LostFocus", K_ADD, 0, 0 },
    { "remove_LostFocus", K_REMOVE, 0, 0 },
    { "add_AcceleratorKeyPressed", K_ADD, 0, 0 },
    { "remove_AcceleratorKeyPressed", K_REMOVE, 0, 0 },
    { "get_ParentWindow", K_GET_HWND, 0, 0 },
    { "put_ParentWindow", K_PUT_HWND, 0, 0 },
    { "NotifyParentWindowPositionChanged", K_NOTIFY_POS, 0, 0 },
    { "Close", K_CLOSE, 0, 0 },
    { "get_CoreWebView2", K_GET_OBJ, IF_VIEW, 0 },
};

/* ICoreWebView2 (slots 3..60) */
static const struct slot tab_view[] = {
    IU,
    { "get_Settings", K_GET_OBJ, IF_SET, 0 },
    { "get_Source", K_GET_URI, 0, 0 },
    { "Navigate", K_NAVIGATE, 0, 0 },
    { "NavigateToString", K_NAV_HTML, 0, 0 },
    { "add_NavigationStarting", K_ADD_EV, EV_NAV_STARTING, 0 },
    { "remove_NavigationStarting", K_REMOVE, 0, 0 },
    { "add_ContentLoading", K_ADD_EV, EV_CONTENT, 0 },
    { "remove_ContentLoading", K_REMOVE, 0, 0 },
    { "add_SourceChanged", K_ADD_EV, EV_SOURCE, 0 },
    { "remove_SourceChanged", K_REMOVE, 0, 0 },
    { "add_HistoryChanged", K_ADD, 0, 0 },
    { "remove_HistoryChanged", K_REMOVE, 0, 0 },
    { "add_NavigationCompleted", K_ADD_EV, EV_NAV_DONE, 0 },
    { "remove_NavigationCompleted", K_REMOVE, 0, 0 },
    { "add_FrameNavigationStarting", K_ADD, 0, 0 },
    { "remove_FrameNavigationStarting", K_REMOVE, 0, 0 },
    { "add_FrameNavigationCompleted", K_ADD, 0, 0 },
    { "remove_FrameNavigationCompleted", K_REMOVE, 0, 0 },
    { "add_ScriptDialogOpening", K_ADD, 0, 0 },
    { "remove_ScriptDialogOpening", K_REMOVE, 0, 0 },
    { "add_PermissionRequested", K_ADD, 0, 0 },
    { "remove_PermissionRequested", K_REMOVE, 0, 0 },
    { "add_ProcessFailed", K_ADD, 0, 0 },
    { "remove_ProcessFailed", K_REMOVE, 0, 0 },
    { "AddScriptToExecuteOnDocumentCreated", K_ADD_SCRIPT, 0, 0 },
    { "RemoveScriptToExecuteOnDocumentCreated", K_NOP, 0, 0 },
    { "ExecuteScript", K_EXEC, 0, 0 },
    { "CapturePreview", K_NOTIMPL, 0, 0 },
    { "Reload", K_NOP, 0, 0 },
    { "PostWebMessageAsJson", K_POST, 0, 0 },
    { "PostWebMessageAsString", K_POST, 0, 0 },
    { "add_WebMessageReceived", K_ADD_EV, EV_WEBMESSAGE, 0 },
    { "remove_WebMessageReceived", K_REMOVE, 0, 0 },
    { "CallDevToolsProtocolMethod", K_NOTIMPL, 0, 0 },
    { "get_BrowserProcessId", K_GET_U32, 0, 0 },
    { "get_CanGoBack", K_GET_BOOL, 0, 0 },
    { "get_CanGoForward", K_GET_BOOL, 0, 0 },
    { "GoBack", K_NOP, 0, 0 },
    { "GoForward", K_NOP, 0, 0 },
    { "GetDevToolsProtocolEventReceiver", K_NOTIMPL, 0, 0 },
    { "Stop", K_NOP, 0, 0 },
    { "add_NewWindowRequested", K_ADD_EV, EV_NEW_WINDOW, 0 },
    { "remove_NewWindowRequested", K_REMOVE, 0, 0 },
    { "add_DocumentTitleChanged", K_ADD, 0, 0 },
    { "remove_DocumentTitleChanged", K_REMOVE, 0, 0 },
    { "get_DocumentTitle", K_GET_WSTR, 0, "" },
    { "AddHostObjectToScript", K_ADD_HOST_OBJ, 0, 0 },
    { "RemoveHostObjectFromScript", K_REM_HOST_OBJ, 0, 0 },
    { "OpenDevToolsWindow", K_NOP, 0, 0 },
    { "add_ContainsFullScreenElementChanged", K_ADD, 0, 0 },
    { "remove_ContainsFullScreenElementChanged", K_REMOVE, 0, 0 },
    { "get_ContainsFullScreenElement", K_GET_BOOL, 0, 0 },
    { "add_WebResourceRequested", K_ADD, 0, 0 },
    { "remove_WebResourceRequested", K_REMOVE, 0, 0 },
    { "AddWebResourceRequestedFilter", K_NOP, 0, 0 },
    { "RemoveWebResourceRequestedFilter", K_NOP, 0, 0 },
    { "add_WindowCloseRequested", K_ADD, 0, 0 },
    { "remove_WindowCloseRequested", K_REMOVE, 0, 0 },
};

/* ICoreWebView2Settings (slots 3..32): the defaults of WebView2 read TRUE; the user agent is the runtime's own (empty here) */
static const struct slot tab_set[] = {
    IU,
    SB("IsScriptEnabled"), SB("IsWebMessageEnabled"), SB("AreDefaultScriptDialogsEnabled"), SB("IsStatusBarEnabled"), SB("AreDevToolsEnabled"),
    SB("AreDefaultContextMenusEnabled"), SB("AreHostObjectsAllowed"), SB("IsZoomControlEnabled"), SB("IsBuiltInErrorPageEnabled"),
    { "get_UserAgent", K_GET_WSTR, 0, "" },
    { "put_UserAgent", K_PUT_TEXT, 0, 0 },
    SB("AreBrowserAcceleratorKeysEnabled"), SB("IsPasswordAutosaveEnabled"), SB("IsGeneralAutofillEnabled"), SB("IsPinchZoomEnabled"),
    SB("IsSwipeNavigationEnabled"),
};

/* ICoreWebView2NavigationCompletedEventArgs (slots 3..5) */
static const struct slot tab_navargs[] = {
    IU,
    { "get_IsSuccess", K_GET_BOOL, 1, 0 },
    { "get_WebErrorStatus", K_GET_U32, 0, 0 },
    { "get_NavigationId", K_GET_U64, 1, 0 },
};

/* ICoreWebView2NavigationStartingEventArgs (slots 3..9, in the IDL's order) */
static const struct slot tab_navstart[] = {
    IU,
    { "get_Uri", K_GET_URI, 0, 0 },
    { "get_IsUserInitiated", K_GET_BOOL, 0, 0 },
    { "get_IsRedirected", K_GET_BOOL, 0, 0 },
    { "get_RequestHeaders", K_GET_OBJ, IF_HEADERS, 0 },
    { "get_Cancel", K_GET_BOOL, 0, 0 },
    { "put_Cancel", K_PUT_BOOL, 0, 0 },
    { "get_NavigationId", K_GET_U64, 1, 0 },
};

/* ICoreWebView2SourceChangedEventArgs (slot 3) */
static const struct slot tab_src[] = {
    IU,
    { "get_IsNewDocument", K_GET_BOOL, 1, 0 },
};

/* ICoreWebView2ContentLoadingEventArgs (slots 3..4) */
static const struct slot tab_content[] = {
    IU,
    { "get_IsErrorPage", K_GET_BOOL, 0, 0 },
    { "get_NavigationId", K_GET_U64, 1, 0 },
};

/* ICoreWebView2HttpRequestHeaders (slots 3..8, the order of the go-webview2 package's vtable, which follows the IDL): the request's headers are none (CHOICE:
 * a header reads as "", none is contained); GetHeaders is not answered (E_NOTIMPL). GetIterator gives an empty iterator (the FL's loop ends at once). */
static const struct slot tab_headers[] = {
    IU,
    { "GetHeader", K_HDR_VALUE, 0, 0 },
    { "GetHeaders", K_NOTIMPL, 0, 0 },
    { "Contains", K_HDR_CONTAINS, 0, 0 },
    { "SetHeader", K_NOP, 0, 0 },
    { "RemoveHeader", K_NOP, 0, 0 },
    { "GetIterator", K_GET_OBJ, IF_HITER, 0 },
};

/* ICoreWebView2HttpHeadersCollectionIterator (slots 3..5, the same source): empty, so get_HasCurrentHeader and MoveNext read FALSE; GetCurrentHeader is not
 * answered (E_NOTIMPL: it fails when there is no current header, as the docs say) */
static const struct slot tab_hiter[] = {
    IU,
    { "GetCurrentHeader", K_NOTIMPL, 0, 0 },
    { "get_HasCurrentHeader", K_GET_BOOL, 0, 0 },
    { "MoveNext", K_GET_BOOL, 0, 0 },
};

/* ICoreWebView2WebMessageReceivedEventArgs (slots 3..5, IDL order) */
static const struct slot tab_webmsg[] = {
    IU,
    { "get_Source", K_GET_URI, 0, 0 },
    { "get_WebMessageAsJson", K_GET_MSG_JSON, 0, 0 },
    { "TryGetWebMessageAsString", K_GET_MSG_STR, 0, 0 },
};

/* ICoreWebView2NewWindowRequestedEventArgs (slots 3..8, IDL order) */
static const struct slot tab_newwin[] = {
    IU,
    { "get_Uri", K_GET_URI, 0, 0 },
    { "put_NewWindow", K_NOP, 0, 0 },
    { "get_NewWindow", K_GET_NULL_OBJ, 0, 0 },
    { "put_Handled", K_PUT_HANDLED, 0, 0 },
    { "get_Handled", K_GET_HANDLED, 0, 0 },
    { "get_IsUserInitiated", K_GET_BOOL, 1, 0 },
};

static const struct slot *const tabs[IF_COUNT] = {
    tab_env, tab_ctrl, tab_view, tab_set, tab_navargs, tab_navstart, tab_src, tab_content, tab_headers, tab_hiter, tab_webmsg, tab_newwin,
};
static const unsigned ntabs[IF_COUNT] = {
    sizeof tab_env / sizeof tab_env[0], sizeof tab_ctrl / sizeof tab_ctrl[0], sizeof tab_view / sizeof tab_view[0],
    sizeof tab_set / sizeof tab_set[0], sizeof tab_navargs / sizeof tab_navargs[0], sizeof tab_navstart / sizeof tab_navstart[0],
    sizeof tab_src / sizeof tab_src[0], sizeof tab_content / sizeof tab_content[0], sizeof tab_headers / sizeof tab_headers[0],
    sizeof tab_hiter / sizeof tab_hiter[0], sizeof tab_webmsg / sizeof tab_webmsg[0], sizeof tab_newwin / sizeof tab_newwin[0],
};

static uint64_t vtab[IF_COUNT][WV_SLOTS_MAX];   /* the vtables the guest reads: the slot pseudo-VAs */
static unsigned slot_base[IF_COUNT];
static unsigned slot_total;
static int vt_ready;

static void vt_init(void)
{
    unsigned i, k, b = 0;

    if (vt_ready) return;
    for (i = 0; i < IF_COUNT; i++) {
        if (ntabs[i] > WV_SLOTS_MAX) ss_stop("WebView2", "a vtable of the model is larger than WV_SLOTS_MAX");
        slot_base[i] = b;
        for (k = 0; k < ntabs[i]; k++) vtab[i][k] = SS_WV2_SLOT_BASE + SS_WV2_SLOT_STEP * (uint64_t)(b + k);
        b += ntabs[i];
    }
    slot_total = b;
    vt_ready = 1;
}

/* a COM object: its first 8 bytes are the vtable pointer (the guest reads them); the rest is the model's state of the object */
typedef struct wv2_obj {
    uint64_t vtbl;
    uint32_t refs;
    uint32_t iface;
    uint32_t id;               /* controller & its view: unique 1-based controller id */
    uint32_t visible;          /* controller: IsVisible */
    int closed;                /* controller & view: Close() was called or parent HWND destroyed */
    int bounds_set;            /* controller: put_Bounds() was called at least once */
    int origin_known;          /* controller: last reported client origin is valid */
    int32_t last_ox;           /* controller: last reported client origin X */
    int32_t last_oy;           /* controller: last reported client origin Y */
    uint64_t hwnd;             /* controller: ParentWindow */
    int32_t bounds[4];         /* controller: Bounds (left, top, right, bottom) */
    struct wv2_obj *view;      /* controller: its CoreWebView2, made by get_CoreWebView2 */
    uint64_t ev[EV_COUNT];     /* view: the handlers of the events of a navigation (0 when none) */
    uint64_t uri;              /* view: the URI of the last navigation; NavigationStarting args: its URI. A UTF-16 copy (0 when none) */
    uint64_t nav_uri;          /* view (Issue #1362): the URI of the navigation that Navigate asked for, a UTF-16 copy (0 when none) */
    int nav_pending;           /* view (Issue #1362): the navigation has been asked and its events are not fired yet */
    int loaded;                /* view: the page reported this controller's pending navigation loaded */
    uint64_t msg_json;         /* WebMessageReceived args: UTF-16 JSON payload */
    uint64_t msg_str;          /* WebMessageReceived args: UTF-16 unquoted string payload */
    int handled;               /* NewWindowRequested args: Handled flag */
    struct {
        char name[64];
        uint64_t disp;
    } host_objs[WV_HOST_OBJ_MAX]; /* view: AddHostObjectToScript IDispatch* entries */
} wv2_obj;

typedef struct {
    int used;
    uint32_t seq;
    uint32_t ctrl_id;
    uint64_t handler;
} wv2_exec_pending;

typedef struct {
    uint32_t kind;
    uint64_t handler;
    wv2_obj *obj;
} wv2_init_pending;

static wv2_exec_pending wv_execs[WV_EXEC_MAX];
static uint32_t wv_exec_seq;
static uint32_t wv_script_seq;

static wv2_init_pending wv_init_q[WV_INIT_MAX];
static unsigned wv_init_head, wv_init_tail, wv_init_count;

/* Live controller registry: isolates concurrent WebView2 controllers (e.g. Browser Sounds/Presets + Buy FL Studio). */
static wv2_obj *wv_ctrls[WV_CTRL_MAX];
static uint32_t wv_next_id;

static wv2_obj *new_obj(unsigned iface)
{
    wv2_obj *o;

    vt_init();
    o = calloc(1, sizeof *o);
    if (o == NULL) ss_stop("WebView2", "no memory for a WebView2 object");
    o->vtbl = (uint64_t)(uintptr_t)vtab[iface];
    o->refs = 1;
    o->iface = iface;
    o->visible = 1;
    return o;
}

static void ctrl_register(wv2_obj *c)
{
    unsigned i, slot = WV_CTRL_MAX;

    c->id = ++wv_next_id;
    for (i = 0; i < WV_CTRL_MAX; i++) {
        if (wv_ctrls[i] == NULL) {
            slot = i;
            break;
        }
    }
    if (slot == WV_CTRL_MAX) {
        for (i = 0; i < WV_CTRL_MAX; i++) {
            int32_t ox = 0, oy = 0;
            if (wv_ctrls[i]->closed || (ss_win_client_origin && wv_ctrls[i]->origin_known && !ss_win_client_origin(wv_ctrls[i]->hwnd, &ox, &oy))) {
                slot = i;
                break;
            }
        }
    }
    if (slot == WV_CTRL_MAX) slot = 0;
    wv_ctrls[slot] = c;
}

static wv2_obj *ctrl_find(uint32_t id)
{
    unsigned i;

    if (id == 0) return NULL;
    for (i = 0; i < WV_CTRL_MAX; i++) {
        wv2_obj *c = wv_ctrls[i];
        if (c != NULL && !c->closed && c->id == id) return c;
    }
    return NULL;
}

static void ctrl_unregister(wv2_obj *c)
{
    unsigned i;

    for (i = 0; i < WV_CTRL_MAX; i++) {
        if (wv_ctrls[i] == c) wv_ctrls[i] = NULL;
    }
}

static unsigned wv_lines;
static uint64_t wv_token;

/* Diagnostic log line (capped at WV_LOG_MAX so noisy AddRef/Release/QueryInterface traffic does not flood stderr). */
static void wlog(const char *method, const char *iface, const char *fmt, ...)
{
    va_list ap;

    if (++wv_lines > WV_LOG_MAX) {
        if (wv_lines == WV_LOG_MAX + 1) fprintf(stderr, "fle: webview2 debug log stops after %u lines (lifecycle events stay active)\n", (unsigned)WV_LOG_MAX);
        return;
    }
    fprintf(stderr, "webview2: %s (%s)", method, iface);
    if (fmt[0] != 0) {
        fputc(' ', stderr);
        va_start(ap, fmt);
        vfprintf(stderr, fmt, ap);
        va_end(ap);
    }
    fputc('\n', stderr);
}

/* Uncapped host-bridge emission for controller/view lifecycle, geometry, visibility, navigation, and messaging events. */
static void wemit(uint32_t id, const char *method, const char *iface, const char *fmt, ...)
{
    va_list ap;

    fprintf(stderr, "webview2: %s (%s) id=%u", method, iface, (unsigned)id);
    if (fmt[0] != 0) {
        fputc(' ', stderr);
        va_start(ap, fmt);
        vfprintf(stderr, fmt, ap);
        va_end(ap);
    }
    fputc('\n', stderr);
    fflush(stderr);
}

static void emit_bounds(wv2_obj *c)
{
    int32_t ox = 0, oy = 0;

    if (ss_win_client_origin && ss_win_client_origin(c->hwnd, &ox, &oy)) {
        c->origin_known = 1;
        c->last_ox = ox;
        c->last_oy = oy;
        wemit(c->id, "put_Bounds", "ICoreWebView2Controller", "bounds=%d,%d,%d,%d origin=%d,%d", c->bounds[0], c->bounds[1], c->bounds[2], c->bounds[3], ox, oy);
    } else {
        wemit(c->id, "put_Bounds", "ICoreWebView2Controller", "bounds=%d,%d,%d,%d origin=none", c->bounds[0], c->bounds[1], c->bounds[2], c->bounds[3]);
    }
}

/* a guest UTF-16 text: its first WV_HEAD units into out (the units outside 0x20..0x7E and the quote as \uXXXX, the backslash doubled, "..." when cut), its length in units into *total */
static void text_of(uint64_t p, char *out, size_t cap, size_t *total)
{
    size_t k, o = 0;
    char tmp[8];

    *total = 0;
    out[0] = 0;
    if (p == 0) {
        snprintf(out, cap, "NULL");
        return;
    }
    for (k = 0; k < WV_SCAN_MAX; k++) {
        uint16_t c = (uint16_t)ss_ld(p + 2u * k, 2);
        if (c == 0) break;
        if (k < WV_HEAD) {
            if (c == '\\') {
                strcpy(tmp, "\\\\");
            } else if (c >= 0x20 && c < 0x7f && c != '"') {
                tmp[0] = (char)c;
                tmp[1] = 0;
            } else {
                snprintf(tmp, sizeof tmp, "\\u%04x", (unsigned)c);
            }
            if (o + strlen(tmp) + 4 < cap) {
                strcpy(out + o, tmp);
                o += strlen(tmp);
            }
        }
        *total = k + 1;
    }
    if (*total > WV_HEAD) strcpy(out + o, "...");
}

/* an IID as its text ({8-4-4-4-12} in lower case) */
static void guid_of(uint64_t p, char *out, size_t cap)
{
    if (p == 0) {
        snprintf(out, cap, "NULL");
        return;
    }
    snprintf(out, cap, "{%08x-%04x-%04x-%02x%02x-%02x%02x%02x%02x%02x%02x}", (unsigned)ss_ld(p, 4), (unsigned)ss_ld(p + 4, 2), (unsigned)ss_ld(p + 6, 2),
             (unsigned)ss_ld(p + 8, 1), (unsigned)ss_ld(p + 9, 1), (unsigned)ss_ld(p + 10, 1), (unsigned)ss_ld(p + 11, 1), (unsigned)ss_ld(p + 12, 1),
             (unsigned)ss_ld(p + 13, 1), (unsigned)ss_ld(p + 14, 1), (unsigned)ss_ld(p + 15, 1));
}

/* a block of the task memory: CoTaskMemAlloc of the guest-facing stub (ss_ole.c), so that the guest's CoTaskMemFree frees it (the docs: the caller of a method that
 * returns a string frees it with CoTaskMemFree; a block that is not from CoTaskMemAlloc stops the run) */
static uint16_t *task_wstr(size_t units)
{
    uint64_t save[3] = { R[0], R[1], R[4] }, p;

    R[1] = (uint64_t)(units * sizeof(uint16_t));
    ss_imp_CoTaskMemAlloc();
    p = R[0];
    R[0] = save[0]; R[1] = save[1]; R[4] = save[2];
    if (p == 0) ss_stop("WebView2", "no task memory for a string of the model");
    return (uint16_t *)(uintptr_t)p;
}

/* a new UTF-16 string for the guest (a task-memory block) */
static uint64_t wstr_new(const char *s)
{
    size_t n = strlen(s), k;
    uint16_t *w = task_wstr(n + 1);

    for (k = 0; k <= n; k++) w[k] = (uint16_t)(unsigned char)s[k];
    return (uint64_t)(uintptr_t)w;
}

/* a copy of a guest UTF-16 text (the guest's own may be freed after the call); 0 for 0 */
static uint64_t utf16_copy(uint64_t p)
{
    size_t k, n = 0;
    uint16_t *w;

    if (p == 0) return 0;
    while (n < WV_SCAN_MAX && ss_ld(p + 2u * n, 2) != 0) n++;
    w = task_wstr(n + 1);
    for (k = 0; k < n; k++) w[k] = (uint16_t)ss_ld(p + 2u * k, 2);
    w[n] = 0;
    return (uint64_t)(uintptr_t)w;
}

/* A completion handler of the guest (ICoreWebView2...CompletedHandler, or the NavigationCompleted handler): its Invoke is the slot after IUnknown (slot 3),
 * called as Invoke(this, a, b) through ss_call_guest. The guest's own vtable gives the function. */
static void complete(uint64_t handler, uint64_t a, uint64_t b)
{
    uint64_t vt, fn;

    if (handler == 0) return;
    if (ss_call_guest == NULL) ss_stop("WebView2", "the guest callback mechanism is not linked: a completion handler cannot be called");
    vt = ss_ld(handler, 8);
    fn = ss_ld(vt + 3u * 8u, 8);
    ss_call_guest(fn, handler, a, b, 0);
}

/* Issue #1362: a handler that is registered (add_*) is kept by WebView2 until it is removed: the object holds a reference, which the guest's own release does not drop. Without it the
 * guest frees the handler when its own reference ends (FL's local interface variable), and the model then calls freed memory: the vtable reads 0, or the thunk of a freed block (the
 * page does not run it). The reference is the IUnknown::AddRef of the handler (slot 1 of its vtable). A removal is not counted back: the handler then lives as long as the run (a choice). */
static void hold_handler(uint64_t handler)
{
    uint64_t vt, fn;

    if (handler == 0 || ss_call_guest == NULL) return;
    vt = ss_ld(handler, 8);
    fn = ss_ld(vt + 1u * 8u, 8);
    ss_call_guest(fn, handler, 0, 0, 0);
}

static void release_handler(uint64_t handler)
{
    uint64_t vt, fn;

    if (handler == 0 || ss_call_guest == NULL) return;
    vt = ss_ld(handler, 8);
    fn = ss_ld(vt + 2u * 8u, 8);
    ss_call_guest(fn, handler, 0, 0, 0);
}

static void wv_host_obj_clear_all(wv2_obj *v)
{
    unsigned i;

    if (v == NULL) return;
    for (i = 0; i < WV_HOST_OBJ_MAX; i++) {
        if (v->host_objs[i].disp != 0) {
            uint64_t d = v->host_objs[i].disp;
            v->host_objs[i].disp = 0;
            v->host_objs[i].name[0] = 0;
            release_handler(d);
        }
    }
}

static void wv_host_obj_set(wv2_obj *v, const char *name, uint64_t disp)
{
    unsigned i, free_slot = WV_HOST_OBJ_MAX;

    if (v == NULL || name == NULL || name[0] == 0) return;
    for (i = 0; i < WV_HOST_OBJ_MAX; i++) {
        if (v->host_objs[i].disp != 0 && strcmp(v->host_objs[i].name, name) == 0) {
            uint64_t old = v->host_objs[i].disp;
            if (disp != 0) {
                hold_handler(disp);
                v->host_objs[i].disp = disp;
            } else {
                v->host_objs[i].disp = 0;
                v->host_objs[i].name[0] = 0;
            }
            release_handler(old);
            return;
        }
        if (v->host_objs[i].disp == 0 && free_slot == WV_HOST_OBJ_MAX) free_slot = i;
    }
    if (disp == 0 || free_slot == WV_HOST_OBJ_MAX) return;
    hold_handler(disp);
    snprintf(v->host_objs[free_slot].name, sizeof v->host_objs[free_slot].name, "%s", name);
    v->host_objs[free_slot].disp = disp;
}

/* Strictly scoped to sender controller `cid` (never cross-controller fallback). */
static uint64_t wv_host_obj_find(uint32_t cid, const char *name)
{
    wv2_obj *c = ctrl_find(cid);
    unsigned i;

    if (c == NULL || c->view == NULL || name == NULL || name[0] == 0) return 0;
    for (i = 0; i < WV_HOST_OBJ_MAX; i++) {
        if (c->view->host_objs[i].disp != 0 && strcmp(c->view->host_objs[i].name, name) == 0) return c->view->host_objs[i].disp;
    }
    return 0;
}

static int wv_hex_digit(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
    if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
    return -1;
}

static size_t wv_utf8_to_utf16_buf(const char *s, size_t n, uint16_t *w, size_t cap)
{
    size_t i = 0, o = 0;

    while (i < n && o + 1u < cap) {
        uint8_t b = (uint8_t)s[i];
        uint32_t cp;
        if (b < 0x80u) {
            cp = b;
            i += 1u;
        } else if ((b & 0xE0u) == 0xC0u && i + 1u < n) {
            cp = ((uint32_t)(b & 0x1Fu) << 6) | ((uint32_t)s[i + 1u] & 0x3Fu);
            i += 2u;
        } else if ((b & 0xF0u) == 0xE0u && i + 2u < n) {
            cp = ((uint32_t)(b & 0x0Fu) << 12) | (((uint32_t)s[i + 1u] & 0x3Fu) << 6) | ((uint32_t)s[i + 2u] & 0x3Fu);
            i += 3u;
        } else if ((b & 0xF8u) == 0xF0u && i + 3u < n) {
            cp = ((uint32_t)(b & 0x07u) << 18) | (((uint32_t)s[i + 1u] & 0x3Fu) << 12) | (((uint32_t)s[i + 2u] & 0x3Fu) << 6) | ((uint32_t)s[i + 3u] & 0x3Fu);
            i += 4u;
        } else {
            cp = 0xFFFDu;
            i += 1u;
        }
        if (cp <= 0xFFFFu) {
            w[o++] = (uint16_t)cp;
        } else if (o + 2u < cap) {
            cp -= 0x10000u;
            w[o++] = (uint16_t)(0xD800u | (cp >> 10));
            w[o++] = (uint16_t)(0xDC00u | (cp & 0x3FFu));
        }
    }
    if (cap > 0) w[o] = 0;
    return o;
}

static const char *wv_json_skip_ws(const char *p, const char *end)
{
    while (p < end && (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')) p++;
    return p;
}

/* Parse a JSON string starting at *pp (which must point to '"'), decoding escapes into freshly allocated UTF-8. */
static char *wv_json_parse_str(const char **pp, const char *end, size_t *out_len)
{
    const char *p = *pp;
    char *buf;
    size_t o = 0, cap;

    *out_len = 0;
    if (p >= end || *p != '"') return NULL;
    p++;
    cap = (size_t)(end - p) + 4u;
    buf = malloc(cap);
    if (!buf) return NULL;
    while (p < end) {
        char c = *p++;
        if (c == '"') {
            buf[o] = 0;
            *out_len = o;
            *pp = p;
            return buf;
        }
        if (c == '\\' && p < end) {
            char e = *p++;
            if (e == '"' || e == '\\' || e == '/') buf[o++] = e;
            else if (e == 'b') buf[o++] = '\b';
            else if (e == 'f') buf[o++] = '\f';
            else if (e == 'n') buf[o++] = '\n';
            else if (e == 'r') buf[o++] = '\r';
            else if (e == 't') buf[o++] = '\t';
            else if (e == 'u' && p + 4 <= end) {
                int h0 = wv_hex_digit(p[0]), h1 = wv_hex_digit(p[1]), h2 = wv_hex_digit(p[2]), h3 = wv_hex_digit(p[3]);
                if (h0 >= 0 && h1 >= 0 && h2 >= 0 && h3 >= 0) {
                    uint32_t cp = (uint32_t)((h0 << 12) | (h1 << 8) | (h2 << 4) | h3);
                    p += 4;
                    if (cp >= 0xD800u && cp <= 0xDBFFu && p + 6 <= end && p[0] == '\\' && p[1] == 'u') {
                        int l0 = wv_hex_digit(p[2]), l1 = wv_hex_digit(p[3]), l2 = wv_hex_digit(p[4]), l3 = wv_hex_digit(p[5]);
                        if (l0 >= 0 && l1 >= 0 && l2 >= 0 && l3 >= 0) {
                            uint32_t lo = (uint32_t)((l0 << 12) | (l1 << 8) | (l2 << 4) | l3);
                            if (lo >= 0xDC00u && lo <= 0xDFFFu) {
                                cp = 0x10000u + (((cp - 0xD800u) << 10) | (lo - 0xDC00u));
                                p += 6;
                            }
                        }
                    }
                    if (cp < 0x80u) {
                        buf[o++] = (char)cp;
                    } else if (cp < 0x800u) {
                        buf[o++] = (char)(0xC0u | (cp >> 6));
                        buf[o++] = (char)(0x80u | (cp & 0x3Fu));
                    } else if (cp < 0x10000u) {
                        buf[o++] = (char)(0xE0u | (cp >> 12));
                        buf[o++] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
                        buf[o++] = (char)(0x80u | (cp & 0x3Fu));
                    } else {
                        buf[o++] = (char)(0xF0u | (cp >> 18));
                        buf[o++] = (char)(0x80u | ((cp >> 12) & 0x3Fu));
                        buf[o++] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
                        buf[o++] = (char)(0x80u | (cp & 0x3Fu));
                    }
                }
            } else {
                buf[o++] = e;
            }
        } else {
            buf[o++] = c;
        }
    }
    free(buf);
    return NULL;
}

static const char *wv_json_skip_val(const char *p, const char *end)
{
    p = wv_json_skip_ws(p, end);
    if (p >= end) return p;
    if (*p == '"') {
        size_t sl = 0;
        char *tmp = wv_json_parse_str(&p, end, &sl);
        free(tmp);
        return p;
    }
    if (*p == '{' || *p == '[') {
        int depth = 0;
        while (p < end) {
            if (*p == '"') {
                size_t sl = 0;
                char *tmp = wv_json_parse_str(&p, end, &sl);
                if (!tmp) return end;
                free(tmp);
                continue;
            }
            if (*p == '{' || *p == '[') depth++;
            else if (*p == '}' || *p == ']') {
                depth--;
                p++;
                if (depth <= 0) return p;
                continue;
            }
            p++;
        }
        return end;
    }
    while (p < end && *p != ',' && *p != '}' && *p != ']' && *p != ' ' && *p != '\t' && *p != '\n' && *p != '\r') p++;
    return p;
}

typedef struct {
    uint8_t iid_null[16];
    uint64_t names_arr[1];
    int32_t dispid;
    int32_t named_put;
    uint8_t var[24];
    uint8_t dp[24];
} wv_disp_call_buf;

/* Dispatches chrome.webview.hostObjects.<host>.<prop> = <val> to guest IDispatch::GetIDsOfNames + Invoke(DISPATCH_PROPERTYPUT). */
static void wv_dispatch_host_set(uint32_t cid, const char *json, size_t n)
{
    const char *p = json, *end = json + n;
    char *host = NULL, *prop = NULL;
    size_t host_len = 0, prop_len = 0;
    const char *val_start = NULL, *val_end = NULL;
    uint64_t disp, vt, fn_ids, fn_inv, bstr = 0;
    uint16_t *wprop = NULL;
    wv_disp_call_buf *cb = NULL;
    uint64_t extra[5];
    int32_t hr;

    if (!ss_call_guest_args || !json || n == 0) return;
    p = wv_json_skip_ws(p, end);
    if (p >= end || *p != '{') return;
    p++;
    while (p < end) {
        char *k;
        size_t kl = 0;
        p = wv_json_skip_ws(p, end);
        if (p >= end || *p == '}') break;
        if (*p == ',') { p++; continue; }
        k = wv_json_parse_str(&p, end, &kl);
        if (!k) break;
        p = wv_json_skip_ws(p, end);
        if (p >= end || *p != ':') { free(k); break; }
        p = wv_json_skip_ws(p + 1, end);
        if (strcmp(k, "h") == 0) {
            free(host);
            host = wv_json_parse_str(&p, end, &host_len);
        } else if (strcmp(k, "p") == 0) {
            free(prop);
            prop = wv_json_parse_str(&p, end, &prop_len);
        } else if (strcmp(k, "v") == 0) {
            val_start = p;
            p = wv_json_skip_val(p, end);
            val_end = p;
        } else {
            p = wv_json_skip_val(p, end);
        }
        free(k);
    }
    if (!host || !prop || prop_len == 0) {
        free(host);
        free(prop);
        return;
    }
    disp = wv_host_obj_find(cid, host);
    if (disp == 0) {
        wlog("host-set", "ICoreWebView2", "id=%u host=\"%s\" prop=\"%s\" -> host object not registered", (unsigned)cid, host, prop);
        free(host);
        free(prop);
        return;
    }
    vt = ss_ld(disp, 8);
    fn_ids = vt ? ss_ld(vt + 5u * 8u, 8) : 0;
    fn_inv = vt ? ss_ld(vt + 6u * 8u, 8) : 0;
    if (!fn_ids || !fn_inv) {
        free(host);
        free(prop);
        return;
    }
    wprop = calloc(prop_len + 2u, sizeof(uint16_t));
    cb = calloc(1, sizeof *cb);
    if (!wprop || !cb) {
        free(wprop);
        free(cb);
        free(host);
        free(prop);
        return;
    }
    (void)wv_utf8_to_utf16_buf(prop, prop_len, wprop, prop_len + 2u);
    cb->names_arr[0] = (uint64_t)(uintptr_t)wprop;
    cb->dispid = -1;
    extra[0] = 0x0400u; /* LOCALE_USER_DEFAULT */
    extra[1] = (uint64_t)(uintptr_t)&cb->dispid;
    hr = (int32_t)(uint32_t)ss_call_guest_args(
        fn_ids,
        disp,
        (uint64_t)(uintptr_t)cb->iid_null,
        (uint64_t)(uintptr_t)cb->names_arr,
        1u,
        extra,
        2u
    );
    if (hr < 0 || cb->dispid == -1) {
        wlog("host-set", "ICoreWebView2", "id=%u host=\"%s\" prop=\"%s\" -> GetIDsOfNames hr=%#x", (unsigned)cid, host, prop, (unsigned)hr);
        free(wprop);
        free(cb);
        free(host);
        free(prop);
        return;
    }
    /* Build VARIANT from JSON value slice [val_start, val_end). */
    if (val_start != NULL && val_end > val_start) {
        if (*val_start == '"') {
            const char *vp = val_start;
            size_t slen = 0;
            char *sval = wv_json_parse_str(&vp, val_end, &slen);
            if (sval && ss_oleaut_bstr_alloc_utf16) {
                uint16_t *wval = calloc(slen + 2u, sizeof(uint16_t));
                if (wval) {
                    size_t wn = wv_utf8_to_utf16_buf(sval, slen, wval, slen + 2u);
                    bstr = ss_oleaut_bstr_alloc_utf16(wval, (uint32_t)wn);
                    free(wval);
                }
            }
            free(sval);
            ss_st((uint64_t)(uintptr_t)cb->var + 0u, 2, 8u); /* VT_BSTR */
            ss_st((uint64_t)(uintptr_t)cb->var + 8u, 8, bstr);
        } else if ((size_t)(val_end - val_start) == 4u && memcmp(val_start, "true", 4) == 0) {
            ss_st((uint64_t)(uintptr_t)cb->var + 0u, 2, 11u); /* VT_BOOL */
            ss_st((uint64_t)(uintptr_t)cb->var + 8u, 2, 0xFFFFu);
        } else if ((size_t)(val_end - val_start) == 5u && memcmp(val_start, "false", 5) == 0) {
            ss_st((uint64_t)(uintptr_t)cb->var + 0u, 2, 11u); /* VT_BOOL */
            ss_st((uint64_t)(uintptr_t)cb->var + 8u, 2, 0u);
        } else if ((size_t)(val_end - val_start) == 4u && memcmp(val_start, "null", 4) == 0) {
            ss_st((uint64_t)(uintptr_t)cb->var + 0u, 2, 0u); /* VT_EMPTY */
        } else if (*val_start == '-' || (*val_start >= '0' && *val_start <= '9')) {
            char num[64];
            size_t nl = (size_t)(val_end - val_start);
            int is_float = 0;
            if (nl >= sizeof num) nl = sizeof num - 1u;
            memcpy(num, val_start, nl);
            num[nl] = 0;
            for (size_t k = 0; k < nl; k++) {
                if (num[k] == '.' || num[k] == 'e' || num[k] == 'E') is_float = 1;
            }
            if (is_float) {
                double dv = strtod(num, NULL);
                uint64_t bits = 0;
                memcpy(&bits, &dv, 8);
                ss_st((uint64_t)(uintptr_t)cb->var + 0u, 2, 5u); /* VT_R8 */
                ss_st((uint64_t)(uintptr_t)cb->var + 8u, 8, bits);
            } else {
                long long iv = strtoll(num, NULL, 10);
                ss_st((uint64_t)(uintptr_t)cb->var + 0u, 2, 3u); /* VT_I4 */
                ss_st((uint64_t)(uintptr_t)cb->var + 8u, 4, (uint32_t)(int32_t)iv);
            }
        }
    }
    cb->named_put = -3; /* DISPID_PROPERTYPUT */
    ss_st((uint64_t)(uintptr_t)cb->dp + 0u, 8, (uint64_t)(uintptr_t)cb->var);
    ss_st((uint64_t)(uintptr_t)cb->dp + 8u, 8, (uint64_t)(uintptr_t)&cb->named_put);
    ss_st((uint64_t)(uintptr_t)cb->dp + 16u, 4, 1u); /* cArgs */
    ss_st((uint64_t)(uintptr_t)cb->dp + 20u, 4, 1u); /* cNamedArgs */
    extra[0] = 4u; /* DISPATCH_PROPERTYPUT */
    extra[1] = (uint64_t)(uintptr_t)cb->dp;
    extra[2] = 0u; /* pVarResult */
    extra[3] = 0u; /* pExcepInfo */
    extra[4] = 0u; /* puArgErr */
    hr = (int32_t)(uint32_t)ss_call_guest_args(
        fn_inv,
        disp,
        (uint64_t)(uint32_t)cb->dispid,
        (uint64_t)(uintptr_t)cb->iid_null,
        0x0400u,
        extra,
        5u
    );
    wlog("host-set", "ICoreWebView2", "id=%u host=\"%s\" prop=\"%s\" dispid=%d -> hr=%#x",
         (unsigned)cid, host, prop, (int)cb->dispid, (unsigned)hr);
    if (bstr != 0 && ss_oleaut_bstr_free) ss_oleaut_bstr_free(bstr);
    free(wprop);
    free(cb);
    free(host);
    free(prop);
}

/* a navigation of the view to `uri` (a UTF-16 copy) has ended at once: its four events, in WebView2's order, each to the handler the page registered (a handler
 * that is not registered is skipped, and its line is not written). Each fired event writes `webview2: fire <event> (<interface>) <arguments>` */
static void fire_navigation(wv2_obj *v, uint64_t uri)
{
    char t[WV_TEXT_MAX];
    size_t n = 0;
    wv2_obj *a;

    v->uri = uri;
    text_of(uri, t, sizeof t, &n);
    if (v->ev[EV_NAV_STARTING] != 0) {
        a = new_obj(IF_NAVSTART);
        a->uri = uri;
        wlog("fire NavigationStarting", "ICoreWebView2", "uri=\"%s\"", t);
        complete(v->ev[EV_NAV_STARTING], (uint64_t)(uintptr_t)v, (uint64_t)(uintptr_t)a);
    }
    if (v->ev[EV_SOURCE] != 0) {
        a = new_obj(IF_SRC);
        wlog("fire SourceChanged", "ICoreWebView2", "isNewDocument=1");
        complete(v->ev[EV_SOURCE], (uint64_t)(uintptr_t)v, (uint64_t)(uintptr_t)a);
    }
    if (v->ev[EV_CONTENT] != 0) {
        a = new_obj(IF_CONTENT);
        wlog("fire ContentLoading", "ICoreWebView2", "isErrorPage=0");
        complete(v->ev[EV_CONTENT], (uint64_t)(uintptr_t)v, (uint64_t)(uintptr_t)a);
    }
    if (v->ev[EV_NAV_DONE] != 0) {
        a = new_obj(IF_NAVARGS);
        wlog("fire NavigationCompleted", "ICoreWebView2", "isSuccess=1 webErrorStatus=0");
        complete(v->ev[EV_NAV_DONE], (uint64_t)(uintptr_t)v, (uint64_t)(uintptr_t)a);
    }
}

/* Untruncated guest UTF-16LE -> freshly allocated UTF-8 (for ss_js_wv2_op). */
static char *wv_utf16_to_utf8(uint64_t p, size_t *out_len)
{
    size_t units = 0, len = 0;
    char *out;

    *out_len = 0;
    if (p == 0) return NULL;
    while (units < WV_SCAN_MAX && ss_ld(p + 2u * units, 2) != 0) units++;
    out = malloc(units * 3u + 1u);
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
    *out_len = len;
    return out;
}

/* UTF-8 bytes -> freshly allocated guest CoTaskMemAlloc UTF-16LE string. */
static uint64_t wv_utf8_to_utf16_task(const char *s, size_t n)
{
    uint16_t *w = task_wstr(n + 1u);
    size_t i = 0, o = 0;

    while (i < n) {
        uint8_t b = (uint8_t)s[i];
        uint32_t cp;
        if (b < 0x80u) {
            cp = b;
            i += 1u;
        } else if ((b & 0xE0u) == 0xC0u && i + 1u < n) {
            cp = ((uint32_t)(b & 0x1Fu) << 6) | ((uint32_t)s[i + 1u] & 0x3Fu);
            i += 2u;
        } else if ((b & 0xF0u) == 0xE0u && i + 2u < n) {
            cp = ((uint32_t)(b & 0x0Fu) << 12) | (((uint32_t)s[i + 1u] & 0x3Fu) << 6) | ((uint32_t)s[i + 2u] & 0x3Fu);
            i += 3u;
        } else if ((b & 0xF8u) == 0xF0u && i + 3u < n) {
            cp = ((uint32_t)(b & 0x07u) << 18) | (((uint32_t)s[i + 1u] & 0x3Fu) << 12) | (((uint32_t)s[i + 2u] & 0x3Fu) << 6) | ((uint32_t)s[i + 3u] & 0x3Fu);
            i += 4u;
        } else {
            cp = 0xFFFDu;
            i += 1u;
        }
        if (cp <= 0xFFFFu) {
            w[o++] = (uint16_t)cp;
        } else if (o + 1u < n + 1u) {
            cp -= 0x10000u;
            w[o++] = (uint16_t)(0xD800u | (cp >> 10));
            w[o++] = (uint16_t)(0xDC00u | (cp & 0x3FFu));
        }
    }
    w[o] = 0;
    return (uint64_t)(uintptr_t)w;
}

static uint64_t wv_json_unquote_utf16(const char *s, size_t n)
{
    char *tmp;
    size_t i, o = 0;
    uint64_t res;

    if (n < 2u || s[0] != '"' || s[n - 1u] != '"') return wv_utf8_to_utf16_task(s, n);
    tmp = malloc(n);
    if (!tmp) return wv_utf8_to_utf16_task(s, n);
    for (i = 1u; i + 1u < n; i++) {
        if (s[i] == '\\' && i + 2u < n) {
            i++;
            if (s[i] == 'n') tmp[o++] = '\n';
            else if (s[i] == 'r') tmp[o++] = '\r';
            else if (s[i] == 't') tmp[o++] = '\t';
            else tmp[o++] = s[i];
        } else {
            tmp[o++] = s[i];
        }
    }
    res = wv_utf8_to_utf16_task(tmp, o);
    free(tmp);
    return res;
}

static void wv_send_op(uint32_t id, uint32_t op, uint32_t seq, uint64_t guest_wstr)
{
    size_t len = 0;
    char *u8 = wv_utf16_to_utf8(guest_wstr, &len);

    if (!u8) {
        ss_js_wv2_op(id, op, seq, "", 0u);
        return;
    }
    ss_js_wv2_op(id, op, seq, u8, (uint32_t)len);
    free(u8);
}

static uint32_t wv_exec_register(uint32_t ctrl_id, uint64_t handler)
{
    uint32_t seq = ++wv_exec_seq;
    unsigned i;

    if (handler == 0) return seq;
    hold_handler(handler);
    for (i = 0; i < WV_EXEC_MAX; i++) {
        if (!wv_execs[i].used) {
            wv_execs[i].used = 1;
            wv_execs[i].seq = seq;
            wv_execs[i].ctrl_id = ctrl_id;
            wv_execs[i].handler = handler;
            return seq;
        }
    }
    wv_execs[0].used = 1;
    wv_execs[0].seq = seq;
    wv_execs[0].ctrl_id = ctrl_id;
    wv_execs[0].handler = handler;
    return seq;
}

static uint64_t wv_exec_take(uint32_t seq)
{
    unsigned i;

    for (i = 0; i < WV_EXEC_MAX; i++) {
        if (wv_execs[i].used && wv_execs[i].seq == seq) {
            uint64_t h = wv_execs[i].handler;
            wv_execs[i].used = 0;
            return h;
        }
    }
    return 0;
}

static void wv_exec_drop_ctrl(uint32_t ctrl_id)
{
    unsigned i;

    for (i = 0; i < WV_EXEC_MAX; i++) {
        if (wv_execs[i].used && wv_execs[i].ctrl_id == ctrl_id) wv_execs[i].used = 0;
    }
}

static wv2_obj *ctrl_find_or_first(uint32_t id)
{
    wv2_obj *c = ctrl_find(id);
    unsigned i;

    if (c != NULL) return c;
    for (i = 0; i < WV_CTRL_MAX; i++) {
        if (wv_ctrls[i] != NULL && !wv_ctrls[i]->closed && wv_ctrls[i]->view != NULL) return wv_ctrls[i];
    }
    return NULL;
}

/* Issue #1362 / Multi-WebView2 isolation: mark controller `id`'s pending navigation as loaded. */
void ss_wv2_page_loaded_id(uint32_t id)
{
    wv2_obj *c = ctrl_find(id);

    if (c != NULL && c->view != NULL && c->view->nav_pending) c->view->loaded = 1;
}

static void wv_init_push(uint32_t kind, uint64_t handler, wv2_obj *obj)
{
    if (handler == 0) return;
    if (wv_init_count >= WV_INIT_MAX) {
        complete(handler, WV_S_OK, (uint64_t)(uintptr_t)obj);
        if (kind == WV_INIT_CTRL && obj->view != NULL && !obj->closed && !obj->view->nav_pending) {
            fire_navigation(obj->view, wstr_new("about:blank"));
        }
        return;
    }
    hold_handler(handler);
    wv_init_q[wv_init_tail].kind = kind;
    wv_init_q[wv_init_tail].handler = handler;
    wv_init_q[wv_init_tail].obj = obj;
    wv_init_tail = (wv_init_tail + 1u) % WV_INIT_MAX;
    wv_init_count++;
}

/* Issue #1362 / Multi-WebView2 isolation & L-106 online bridge: complete deferred async WebView2 environment/controller
 * creations (so TCustomEdgeBrowser.Navigate stores FLastURI before CreateWebViewControllerCompleted runs, matching real
 * Windows WebView2), fire pending navigations, and drain inbound WebMessageReceived / ExecuteScript / NewWindowRequested. */
void ss_wv2_pump(void)
{
    static char reply_buf[65536];
    unsigned i;

    for (i = 0; i < WV_INIT_MAX && wv_init_count > 0; i++) {
        wv2_init_pending p = wv_init_q[wv_init_head];
        wv_init_head = (wv_init_head + 1u) % WV_INIT_MAX;
        wv_init_count--;
        if (p.kind == WV_INIT_ENV) {
            complete(p.handler, WV_S_OK, (uint64_t)(uintptr_t)p.obj);
            release_handler(p.handler);
        } else if (p.kind == WV_INIT_CTRL) {
            ss_win_iview iv;
            int alive = !p.obj->closed && (p.obj->hwnd == 0 || !ss_win_input_view || (ss_win_input_view(p.obj->hwnd, &iv) && iv.live));
            if (alive) {
                complete(p.handler, WV_S_OK, (uint64_t)(uintptr_t)p.obj);
                if (p.obj->view != NULL && !p.obj->closed && !p.obj->view->nav_pending) {
                    fire_navigation(p.obj->view, wstr_new("about:blank"));
                }
            } else if (!p.obj->closed) {
                p.obj->closed = 1;
                ctrl_unregister(p.obj);
            }
            release_handler(p.handler);
        }
    }

    for (i = 0; i < WV_CTRL_MAX; i++) {
        wv2_obj *c = wv_ctrls[i];
        wv2_obj *v;

        if (c == NULL || c->closed || c->view == NULL) continue;
        v = c->view;
        if (!v->loaded || !v->nav_pending) continue;
        v->loaded = 0;
        v->nav_pending = 0;
        fire_navigation(v, v->nav_uri);
    }

    for (i = 0; i < 64u; i++) {
        uint32_t meta[3] = { 0, 0, 0 };
        int n = ss_js_wv2_poll(meta, reply_buf, (uint32_t)(sizeof reply_buf - 1u));
        uint32_t cid = meta[0], kind = meta[1], seq = meta[2];

        if (n < 0) break;
        if ((size_t)n >= sizeof reply_buf) n = (int)(sizeof reply_buf - 1u);
        reply_buf[n] = 0;

        if (kind == WV_REPLY_MESSAGE) {
            wv2_obj *c = ctrl_find_or_first(cid);
            if (c != NULL && c->view != NULL && c->view->ev[EV_WEBMESSAGE] != 0) {
                wv2_obj *a = new_obj(IF_WEBMSG);
                a->uri = c->view->uri;
                a->msg_json = wv_utf8_to_utf16_task(reply_buf, (size_t)n);
                a->msg_str = wv_json_unquote_utf16(reply_buf, (size_t)n);
                wlog("fire WebMessageReceived", "ICoreWebView2", "id=%u bytes=%d", (unsigned)c->id, n);
                complete(c->view->ev[EV_WEBMESSAGE], (uint64_t)(uintptr_t)c->view, (uint64_t)(uintptr_t)a);
            }
        } else if (kind == WV_REPLY_EXEC) {
            uint64_t handler = wv_exec_take(seq);
            if (handler != 0) {
                uint64_t rstr = wv_utf8_to_utf16_task(reply_buf, (size_t)n);
                wlog("complete ExecuteScript", "ICoreWebView2", "seq=%u bytes=%d", (unsigned)seq, n);
                complete(handler, WV_S_OK, rstr);
            }
        } else if (kind == WV_REPLY_NEWWIN) {
            wv2_obj *c = ctrl_find_or_first(cid);
            int handled = 0;
            if (c != NULL && c->view != NULL && c->view->ev[EV_NEW_WINDOW] != 0) {
                wv2_obj *a = new_obj(IF_NEWWIN);
                a->uri = wv_utf8_to_utf16_task(reply_buf, (size_t)n);
                a->handled = 0;
                wlog("fire NewWindowRequested", "ICoreWebView2", "id=%u bytes=%d", (unsigned)c->id, n);
                complete(c->view->ev[EV_NEW_WINDOW], (uint64_t)(uintptr_t)c->view, (uint64_t)(uintptr_t)a);
                handled = a->handled;
            }
            if (!handled && n > 0 && (strncmp(reply_buf, "https://", 8) == 0 || strncmp(reply_buf, "http://", 7) == 0)) {
                fprintf(stderr, "ss-open-url: %s\n", reply_buf);
                fflush(stderr);
            }
        } else if (kind == WV_REPLY_HOST_SET) {
            wv_dispatch_host_set(cid, reply_buf, (size_t)n);
        }
    }
}

/* the method of a slot: the arguments are read first, because a completion handler (guest code) changes R */
static void call_slot(unsigned iface, unsigned k)
{
    const struct slot *s = &tabs[iface][k];
    wv2_obj *o = (wv2_obj *)(uintptr_t)R[1];
    uint64_t a2 = R[2], a8 = R[8], ret = WV_S_OK;
    const char *in = iface_name[iface];
    char t[WV_TEXT_MAX], g[48];
    size_t n = 0;
    unsigned i;

    switch (s->kind) {
    case K_QI:
        guid_of(a2, g, sizeof g);
        if (strcmp(g, IID_IUNKNOWN) == 0 && a8 != 0) {
            o->refs++;
            ss_st(a8, 8, R[1]);
            wlog(s->name, in, "iid=%s -> this", g);
        } else {
            if (a8 != 0) ss_st(a8, 8, 0);
            wlog(s->name, in, "iid=%s -> E_NOINTERFACE", g);
            ret = WV_E_NOINTERFACE;
        }
        break;
    case K_ADDREF:
        o->refs++;
        ret = o->refs;
        wlog(s->name, in, "refs=%u", o->refs);
        break;
    case K_RELEASE:
        if (o->refs > 0) o->refs--;
        ret = o->refs;
        wlog(s->name, in, "refs=%u", o->refs);
        break;
    case K_NOTIMPL:
        wlog(s->name, in, "-> E_NOTIMPL");
        ret = WV_E_NOTIMPL;
        break;
    case K_NOP:
        wlog(s->name, in, "");
        break;
    case K_CREATE_CTRL: {
        wv2_obj *c = new_obj(IF_CTRL);
        c->hwnd = a2;
        ctrl_register(c);
        wlog(s->name, in, "id=%u hwnd=%#llx handler=%#llx", (unsigned)c->id, (unsigned long long)a2, (unsigned long long)a8);
        wv_init_push(WV_INIT_CTRL, a8, c);
        break;
    }
    case K_GET_WSTR:
        wlog(s->name, in, "-> \"%s\"", s->text);
        if (a2 == 0) ret = WV_E_INVALIDARG;
        else ss_st(a2, 8, wstr_new(s->text));
        break;
    case K_GET_OBJ: {
        wv2_obj *x;
        if (o->iface == IF_CTRL && s->arg == IF_VIEW) {
            if (o->view == NULL) {
                o->view = new_obj(IF_VIEW);
                o->view->id = o->id;
            }
            x = o->view;
        } else {
            x = new_obj(s->arg);
        }
        wlog(s->name, in, "id=%u -> %s %#llx", (unsigned)o->id, iface_name[s->arg], (unsigned long long)(uintptr_t)x);
        if (a2 == 0) ret = WV_E_INVALIDARG;
        else ss_st(a2, 8, (uint64_t)(uintptr_t)x);
        break;
    }
    case K_GET_VISIBLE:
        wlog(s->name, in, "-> %u", o->visible);
        if (a2 == 0) ret = WV_E_INVALIDARG;
        else ss_st(a2, 4, o->visible);
        break;
    case K_PUT_VISIBLE:
        o->visible = (uint32_t)a2 != 0;
        if (!o->closed) wemit(o->id, s->name, in, "isVisible=%u", o->visible);
        break;
    case K_PUT_BOOL:
        wlog(s->name, in, "value=%u", (uint32_t)a2);
        break;
    case K_GET_BOOL:
        wlog(s->name, in, "-> %u", s->arg);
        if (a2 == 0) ret = WV_E_INVALIDARG;
        else ss_st(a2, 4, s->arg);
        break;
    case K_GET_U32:
        wlog(s->name, in, "-> %u", s->arg);
        if (a2 == 0) ret = WV_E_INVALIDARG;
        else ss_st(a2, 4, s->arg);
        break;
    case K_GET_U64:
        wlog(s->name, in, "-> %u", s->arg);
        if (a2 == 0) ret = WV_E_INVALIDARG;
        else ss_st(a2, 8, s->arg);
        break;
    case K_GET_RECT:
        wlog(s->name, in, "-> %d,%d,%d,%d", o->bounds[0], o->bounds[1], o->bounds[2], o->bounds[3]);
        if (a2 == 0) ret = WV_E_INVALIDARG;
        else for (i = 0; i < 4; i++) ss_st(a2 + 4u * i, 4, (uint32_t)o->bounds[i]);
        break;
    case K_PUT_RECT: {
        if (a2 == 0) {
            wlog(s->name, in, "bounds=NULL");
            ret = WV_E_INVALIDARG;
            break;
        }
        for (i = 0; i < 4; i++) o->bounds[i] = (int32_t)(uint32_t)ss_ld(a2 + 4u * i, 4);
        o->bounds_set = 1;
        if (!o->closed) {
            emit_bounds(o);
            /* Issue #1483: the controller draws nothing, so the area it covers takes the desk's colour until the page's face covers it */
            if (ss_win_fill_unpainted) {
                uint64_t painted = ss_win_fill_unpainted(o->hwnd, o->bounds[0], o->bounds[1], o->bounds[2], o->bounds[3], (SS_DESK_BACKGROUND_R << 16) | (SS_DESK_BACKGROUND_G << 8) | SS_DESK_BACKGROUND_B);
                wlog(s->name, in, "id=%u painted %llu pixels with the desk colour (no window painted them)", (unsigned)o->id, (unsigned long long)painted);
            }
        }
        break;
    }
    case K_GET_HWND:
        wlog(s->name, in, "-> %#llx", (unsigned long long)o->hwnd);
        if (a2 == 0) ret = WV_E_INVALIDARG;
        else ss_st(a2, 8, o->hwnd);
        break;
    case K_PUT_HWND:
        o->hwnd = a2;
        wlog(s->name, in, "id=%u hwnd=%#llx", (unsigned)o->id, (unsigned long long)a2);
        if (o->bounds_set && !o->closed) emit_bounds(o);
        break;
    case K_NOTIFY_POS:
        if (o->bounds_set && !o->closed) emit_bounds(o);
        break;
    case K_CLOSE:
        if (!o->closed) {
            o->closed = 1;
            o->visible = 0;
            if (o->view != NULL) {
                o->view->closed = 1;
                o->view->nav_pending = 0;
                o->view->loaded = 0;
                wv_host_obj_clear_all(o->view);
            }
            ctrl_unregister(o);
            wv_exec_drop_ctrl(o->id);
            wemit(o->id, s->name, in, "");
        }
        break;
    case K_GET_DBL:
        wlog(s->name, in, "-> 1.0");
        if (a2 == 0) ret = WV_E_INVALIDARG;
        else ss_st(a2, 8, UINT64_C(0x3FF0000000000000));
        break;
    case K_PUT_DBL:
        wlog(s->name, in, "(the value is in xmm; not read)");
        break;
    case K_GET_URI:
        /* Issue #1362: get_Source answers the URI of the last navigation (the first about:blank); before any, the empty string */
        if (o->uri != 0) text_of(o->uri, t, sizeof t, &n);
        else snprintf(t, sizeof t, "%s", "");
        wlog(s->name, in, "-> \"%s\"", t);
        if (a2 == 0) ret = WV_E_INVALIDARG;
        else ss_st(a2, 8, o->uri != 0 ? utf16_copy(o->uri) : wstr_new(""));
        break;
    case K_GET_MSG_JSON:
        if (a2 == 0) ret = WV_E_INVALIDARG;
        else ss_st(a2, 8, o->msg_json != 0 ? utf16_copy(o->msg_json) : wstr_new("null"));
        break;
    case K_GET_MSG_STR:
        if (a2 == 0) ret = WV_E_INVALIDARG;
        else ss_st(a2, 8, o->msg_str != 0 ? utf16_copy(o->msg_str) : wstr_new(""));
        break;
    case K_GET_HANDLED:
        if (a2 == 0) ret = WV_E_INVALIDARG;
        else ss_st(a2, 4, o->handled ? 1u : 0u);
        break;
    case K_PUT_HANDLED:
        o->handled = (uint32_t)a2 != 0u;
        break;
    case K_GET_NULL_OBJ:
        if (a2 == 0) ret = WV_E_INVALIDARG;
        else ss_st(a2, 8, 0);
        break;
    case K_HDR_VALUE:
        text_of(a2, t, sizeof t, &n);
        wlog(s->name, in, "name=\"%s\" -> \"\"", t);
        if (a8 == 0) ret = WV_E_INVALIDARG;
        else ss_st(a8, 8, wstr_new(""));
        break;
    case K_HDR_CONTAINS:
        text_of(a2, t, sizeof t, &n);
        wlog(s->name, in, "name=\"%s\" -> 0", t);
        if (a8 == 0) ret = WV_E_INVALIDARG;
        else ss_st(a8, 4, 0);
        break;
    case K_ADD:
        hold_handler(a2);
        if (a8 != 0) ss_st(a8, 8, ++wv_token);
        wlog(s->name, in, "handler=%#llx token=%llu", (unsigned long long)a2, (unsigned long long)(a8 != 0 ? wv_token : 0));
        break;
    case K_ADD_EV:
        hold_handler(a2);
        if (a8 != 0) ss_st(a8, 8, ++wv_token);
        o->ev[s->arg] = a2;
        wlog(s->name, in, "handler=%#llx token=%llu", (unsigned long long)a2, (unsigned long long)(a8 != 0 ? wv_token : 0));
        break;
    case K_ADD_SCRIPT: {
        char id_str[24];
        uint32_t sid = ++wv_script_seq;

        text_of(a2, t, sizeof t, &n);
        wlog(s->name, in, "script=\"%s\" units=%zu handler=%#llx", t, n, (unsigned long long)a8);
        if (!o->closed && a2 != 0) wv_send_op(o->id, WV_OP_ADD_SCRIPT, sid, a2);
        snprintf(id_str, sizeof id_str, "%u", (unsigned)sid);
        complete(a8, WV_S_OK, wstr_new(id_str));
        break;
    }
    case K_REMOVE:
        wlog(s->name, in, "token=%llu", (unsigned long long)a2);
        break;
    case K_NAVIGATE:
        text_of(a2, t, sizeof t, &n);
        wlog(s->name, in, "uri=\"%s\" units=%zu", t, n);
        /* Issue #1362 / Multi-WebView2 isolation: record pending navigation on THIS view and send untruncated URI to host. */
        if (a2 != 0 && !o->closed) {
            o->nav_uri = utf16_copy(a2);
            o->nav_pending = 1;
            o->loaded = 0;
            wv_send_op(o->id, WV_OP_NAVIGATE, 0u, a2);
        }
        break;
    case K_NAV_HTML:
        text_of(a2, t, sizeof t, &n);
        wlog(s->name, in, "html=\"%s\" units=%zu", t, n);
        if (a2 != 0 && !o->closed) {
            o->nav_uri = wstr_new("about:blank");
            o->nav_pending = 1;
            o->loaded = 0;
            wv_send_op(o->id, WV_OP_NAV_HTML, 0u, a2);
        }
        break;
    case K_EXEC:
        text_of(a2, t, sizeof t, &n);
        wlog(s->name, in, "script=\"%s\" units=%zu handler=%#llx", t, n, (unsigned long long)a8);
        if (!o->closed && a2 != 0) {
            uint32_t seq = wv_exec_register(o->id, a8);
            wv_send_op(o->id, WV_OP_EXEC, seq, a2);
        } else {
            complete(a8, WV_S_OK, wstr_new("null"));
        }
        break;
    case K_POST:
        text_of(a2, t, sizeof t, &n);
        wlog(s->name, in, "message=\"%s\" units=%zu", t, n);
        if (!o->closed && a2 != 0) wv_send_op(o->id, WV_OP_POST, 0u, a2);
        break;
    case K_PUT_TEXT:
        text_of(a2, t, sizeof t, &n);
        wlog(s->name, in, "value=\"%s\" units=%zu", t, n);
        break;
    case K_ADD_HOST_OBJ: {
        size_t u8_len = 0;
        char *nm = wv_utf16_to_utf8(a2, &u8_len);
        uint64_t disp = 0;
        if (a8 != 0) {
            uint64_t vp = a8;
            uint16_t vt = (uint16_t)ss_ld(vp, 2);
            if (vt == (0x4000u | 12u)) { /* VT_BYREF | VT_VARIANT */
                vp = ss_ld(vp + 8u, 8);
                vt = vp ? (uint16_t)ss_ld(vp, 2) : 0u;
            }
            if ((vt & 0x0FFFu) == 9u || (vt & 0x0FFFu) == 13u) { /* VT_DISPATCH / VT_UNKNOWN */
                if (vt & 0x4000u) {
                    uint64_t ptr = ss_ld(vp + 8u, 8);
                    disp = ptr ? ss_ld(ptr, 8) : 0;
                } else {
                    disp = ss_ld(vp + 8u, 8);
                }
            }
        }
        wlog(s->name, in, "id=%u name=\"%s\" disp=%#llx", (unsigned)o->id, nm ? nm : "", (unsigned long long)disp);
        if (nm && nm[0] != 0 && disp != 0) wv_host_obj_set(o, nm, disp);
        free(nm);
        break;
    }
    case K_REM_HOST_OBJ: {
        size_t u8_len = 0;
        char *nm = wv_utf16_to_utf8(a2, &u8_len);
        wlog(s->name, in, "id=%u name=\"%s\"", (unsigned)o->id, nm ? nm : "");
        if (nm && nm[0] != 0) wv_host_obj_set(o, nm, 0);
        free(nm);
        break;
    }
    default:
        ss_stop("WebView2", "a slot of the model has no kind");
    }
    R[0] = ret;
}

int ss_wv2_try_slot(uint64_t va)
{
    uint64_t id;
    unsigned i;

    vt_init();
    if (va < SS_WV2_SLOT_BASE || va >= SS_WV2_SLOT_BASE + SS_WV2_SLOT_STEP * (uint64_t)slot_total || (va - SS_WV2_SLOT_BASE) % SS_WV2_SLOT_STEP != 0) return 0;
    id = (va - SS_WV2_SLOT_BASE) / SS_WV2_SLOT_STEP;
    for (i = 0; i < IF_COUNT; i++) {
        if (id >= slot_base[i] && id < slot_base[i] + ntabs[i]) {
            call_slot(i, (unsigned)(id - slot_base[i]));
            return 1;
        }
    }
    return 0;
}

/* The environment is handed to the completed handler asynchronously on the next ss_wv2_pump() tick
 * (matching real Microsoft Edge WebView2), and the call returns S_OK immediately. */
static void make_env(uint64_t handler)
{
    wv2_obj *env;

    if (handler == 0) {
        R[0] = WV_E_INVALIDARG;
        return;
    }
    env = new_obj(IF_ENV);
    wv_init_push(WV_INIT_ENV, handler, env);
    R[0] = WV_S_OK;
}

/* webview2loader.dll!CreateCoreWebView2EnvironmentWithOptions(PCWSTR browserExecutableFolder rcx, PCWSTR userDataFolder rdx, options r8, handler r9) */
void ss_imp_CreateCoreWebView2EnvironmentWithOptions(void)
{
    uint64_t folder = R[1], data = R[2], options = R[8], handler = R[9];
    char f[WV_TEXT_MAX], d[WV_TEXT_MAX];
    size_t n = 0;

    text_of(folder, f, sizeof f, &n);
    text_of(data, d, sizeof d, &n);
    wlog("CreateCoreWebView2EnvironmentWithOptions", "WebView2Loader", "browser=\"%s\" userData=\"%s\" options=%#llx handler=%#llx", f, d,
         (unsigned long long)options, (unsigned long long)handler);
    make_env(handler);
}

/* webview2loader.dll!CreateCoreWebView2Environment(handler rcx) */
void ss_imp_CreateCoreWebView2Environment(void)
{
    wlog("CreateCoreWebView2Environment", "WebView2Loader", "handler=%#llx", (unsigned long long)R[1]);
    make_env(R[1]);
}

/* webview2loader.dll!GetAvailableCoreWebView2BrowserVersionString(PCWSTR browserExecutableFolder rcx, LPWSTR *versionInfo rdx): the runtime's version, in a string of its own */
void ss_imp_GetAvailableCoreWebView2BrowserVersionString(void)
{
    uint64_t folder = R[1], out = R[2];
    char f[WV_TEXT_MAX];
    size_t n = 0;

    text_of(folder, f, sizeof f, &n);
    wlog("GetAvailableCoreWebView2BrowserVersionString", "WebView2Loader", "browser=\"%s\" -> \"%s\"", f, WV_VERSION);
    if (out == 0) {
        R[0] = WV_E_INVALIDARG;
        return;
    }
    ss_st(out, 8, wstr_new(WV_VERSION));
    R[0] = WV_S_OK;
}

/* the version as four numbers (a dotted decimal of at most four parts); 0 when the text is not one */
static int read_version(uint64_t p, unsigned long v[4])
{
    unsigned long cur = 0;
    int digits = 0;
    unsigned part = 0;
    size_t k;

    if (p == 0) return 0;
    for (k = 0;; k++) {
        uint16_t c = (uint16_t)ss_ld(p + 2u * k, 2);
        if (c == 0) break;
        if (k >= 64) return 0;
        if (c >= '0' && c <= '9') {
            cur = cur * 10 + (c - '0');
            digits = 1;
        } else if (c == '.' && digits && part < 3) {
            v[part++] = cur;
            cur = 0;
            digits = 0;
        } else {
            return 0;
        }
    }
    if (!digits) return 0;
    v[part] = cur;
    for (part++; part < 4; part++) v[part] = 0;
    return 1;
}

/* webview2loader.dll!CompareBrowserVersions(PCWSTR v1 rcx, PCWSTR v2 rdx, int *result r8): -1, 0 or 1 by the parts in order (missing parts count as 0) */
void ss_imp_CompareBrowserVersions(void)
{
    uint64_t a = R[1], b = R[2], out = R[8];
    unsigned long va[4], vb[4];
    char ta[WV_TEXT_MAX], tb[WV_TEXT_MAX];
    int r = 0;
    size_t n = 0;
    unsigned i;

    text_of(a, ta, sizeof ta, &n);
    text_of(b, tb, sizeof tb, &n);
    if (!read_version(a, va) || !read_version(b, vb) || out == 0) {
        wlog("CompareBrowserVersions", "WebView2Loader", "v1=\"%s\" v2=\"%s\" -> E_INVALIDARG", ta, tb);
        R[0] = WV_E_INVALIDARG;
        return;
    }
    for (i = 0; i < 4; i++) {
        if (va[i] != vb[i]) {
            r = va[i] < vb[i] ? -1 : 1;
            break;
        }
    }
    wlog("CompareBrowserVersions", "WebView2Loader", "v1=\"%s\" v2=\"%s\" -> %d", ta, tb, r);
    ss_st(out, 4, (uint64_t)(int64_t)r);
    R[0] = WV_S_OK;
}

/* Issue #1376 / Multi-WebView2 isolation: per-controller front occlusion query:
 * word 0 = -1 when controller `id` is closed or its parent HWND was destroyed (signals host to destroy its iframe immediately);
 * otherwise word 0 = number of windows painted over this controller's screen rect, followed by l, t, r, b quads.
 * Walks top-level z-order (ss_win_input_toplevels) so popups/menus/dialogs above the controller's root owner are never missed or truncated,
 * hides the controller when its host HWND is not visible, and clips click-through full-screen layered overlays (WS_EX_LAYERED | WS_EX_TRANSPARENT,
 * e.g. TTutorialHighlightForm) to their opaque callout/tooltip pixels instead of emitting a full-screen rect that would swallow sibling dialogs.
 * Also detects parent window movement and emits updated put_Bounds so dragged windows never leave their iframe behind. */
#define WV_FRONT_MAX         64u
#define WV_TOPLVL_MAX        512u
#define WV_WS_EX_TRANSPARENT 0x00000020u
static int32_t front_words[1 + 4 * WV_FRONT_MAX];
static uint64_t wv_top_hs[WV_TOPLVL_MAX];

static int wv_rect_has(const int32_t *rects, unsigned n, int32_t l, int32_t t, int32_t r, int32_t b)
{
    unsigned i;

    for (i = 0; i < n; i++) {
        if (rects[4u * i] == l && rects[4u * i + 1u] == t && rects[4u * i + 2u] == r && rects[4u * i + 3u] == b) return 1;
    }
    return 0;
}

static void wv_rect_push(int32_t *rects, unsigned *n, unsigned cap, int32_t l, int32_t t, int32_t r, int32_t b)
{
    if (l >= r || t >= b || *n >= cap) return;
    if (wv_rect_has(rects, *n, l, t, r, b)) return;
    rects[4u * (*n)] = l;
    rects[4u * (*n) + 1u] = t;
    rects[4u * (*n) + 2u] = r;
    rects[4u * (*n) + 3u] = b;
    (*n)++;
}

#define WV_OVL_CACHE_CAP 8u
typedef struct {
    int valid;
    uint32_t lid;
    uint64_t updates;
    uint32_t const_alpha;
    uint32_t sw, sh;
    int32_t wx0, wy0, fl, ft, fr, fb;
    int hit;
    int32_t ol, ot, or_, ob;
} wv_ovl_cache_entry;

static wv_ovl_cache_entry wv_ovl_cache[WV_OVL_CACHE_CAP];
static unsigned wv_ovl_cache_next;

static int wv_scan_transparent_overlay(uint32_t lid, uint64_t updates, const ss_rsurf *s, uint32_t const_alpha,
                                       int32_t wx0, int32_t wy0, int32_t fl, int32_t ft, int32_t fr, int32_t fb,
                                       int32_t *ol, int32_t *ot, int32_t *or_, int32_t *ob)
{
    int64_t sw, sh;
    int64_t ix0, iy0, ix1, iy1;
    int64_t min_x, min_y, max_x = -1, max_y = -1;
    uint32_t thresh, min_a;
    int64_t step, x, y;
    unsigned ci;
    wv_ovl_cache_entry *ce;

    if (!s->bits || s->bpp != 32u || s->width == 0u || s->height == 0u || s->stride < s->width * 4u) return 0;
    for (ci = 0; ci < WV_OVL_CACHE_CAP; ci++) {
        ce = &wv_ovl_cache[ci];
        if (ce->valid && ce->lid == lid && ce->updates == updates && ce->const_alpha == const_alpha &&
            ce->sw == s->width && ce->sh == s->height && ce->wx0 == wx0 && ce->wy0 == wy0 &&
            ce->fl == fl && ce->ft == ft && ce->fr == fr && ce->fb == fb) {
            if (ce->hit) {
                *ol = ce->ol;
                *ot = ce->ot;
                *or_ = ce->or_;
                *ob = ce->ob;
                return 1;
            }
            return 0;
        }
    }

    ce = &wv_ovl_cache[wv_ovl_cache_next++ % WV_OVL_CACHE_CAP];
    ce->valid = 1;
    ce->lid = lid;
    ce->updates = updates;
    ce->const_alpha = const_alpha;
    ce->sw = s->width;
    ce->sh = s->height;
    ce->wx0 = wx0;
    ce->wy0 = wy0;
    ce->fl = fl;
    ce->ft = ft;
    ce->fr = fr;
    ce->fb = fb;
    ce->hit = 0;

    if (const_alpha == 0u) return 0;
    sw = (int64_t)s->width;
    sh = (int64_t)s->height;
    min_x = sw;
    min_y = sh;
    ix0 = (int64_t)fl - (int64_t)wx0;
    iy0 = (int64_t)ft - (int64_t)wy0;
    ix1 = (int64_t)fr - (int64_t)wx0;
    iy1 = (int64_t)fb - (int64_t)wy0;
    if (ix0 < 0) ix0 = 0;
    if (iy0 < 0) iy0 = 0;
    if (ix1 > sw) ix1 = sw;
    if (iy1 > sh) iy1 = sh;
    if (ix0 >= ix1 || iy0 >= iy1) return 0;
    /* Full-screen tutorial overlays paint a semi-transparent scrim (alpha ~64..128) plus an opaque tooltip card (alpha >= 200);
     * ignore the translucent scrim so sibling WebView2 faces stay visible while clipping out the opaque callout box cleanly. */
    thresh = (s->width >= 800u && s->height >= 600u) ? 192u : 128u;
    min_a = (thresh * 255u + const_alpha - 1u) / const_alpha;
    if (min_a > 255u) return 0;
    step = (s->width >= 800u && s->height >= 600u) ? 8 : 2;
    for (y = iy0; y < iy1; y += step) {
        const uint8_t *row = s->bits + (size_t)y * (size_t)s->stride;
        for (x = ix0; x < ix1; x += step) {
            if (row[(size_t)x * 4u + 3u] >= min_a) {
                if (x < min_x) min_x = x;
                if (x > max_x) max_x = x;
                if (y < min_y) min_y = y;
                if (y > max_y) max_y = y;
            }
        }
    }
    if (max_x < min_x || max_y < min_y) return 0;
    min_x = min_x > step ? min_x - step : 0;
    min_y = min_y > step ? min_y - step : 0;
    max_x = max_x + step + 1 < sw ? max_x + step + 1 : sw;
    max_y = max_y + step + 1 < sh ? max_y + step + 1 : sh;
    ce->hit = 1;
    ce->ol = (int32_t)((int64_t)wx0 + min_x);
    ce->ot = (int32_t)((int64_t)wy0 + min_y);
    ce->or_ = (int32_t)((int64_t)wx0 + max_x);
    ce->ob = (int32_t)((int64_t)wy0 + max_y);
    *ol = ce->ol;
    *ot = ce->ot;
    *or_ = ce->or_;
    *ob = ce->ob;
    return 1;
}

static void wv_close_destroyed(wv2_obj *c)
{
    c->closed = 1;
    c->visible = 0;
    if (c->view != NULL) {
        c->view->closed = 1;
        c->view->nav_pending = 0;
        c->view->loaded = 0;
        wv_host_obj_clear_all(c->view);
    }
    ctrl_unregister(c);
}

__attribute__((used)) const int32_t *ss_webview2_front_of(uint32_t id)
{
    int32_t ox = 0, oy = 0, fl, ft, fr, fb;
    unsigned n = 0;
    wv2_obj *c = ctrl_find(id);

    if (c == NULL) {
        front_words[0] = -1;
        return front_words;
    }
    front_words[0] = 0;
    if (!c->bounds_set || !ss_win_client_origin) return front_words;
    if (!ss_win_client_origin(c->hwnd, &ox, &oy)) {
        if (c->origin_known) {
            wv_close_destroyed(c);
            front_words[0] = -1;
        }
        return front_words;
    }
    if (!c->origin_known || ox != c->last_ox || oy != c->last_oy) {
        c->origin_known = 1;
        c->last_ox = ox;
        c->last_oy = oy;
        wemit(c->id, "put_Bounds", "ICoreWebView2Controller", "bounds=%d,%d,%d,%d origin=%d,%d", c->bounds[0], c->bounds[1], c->bounds[2], c->bounds[3], ox, oy);
    }
    fl = ox + c->bounds[0];
    ft = oy + c->bounds[1];
    fr = ox + c->bounds[2];
    fb = oy + c->bounds[3];
    if (fl >= fr || ft >= fb) return front_words;

    if (ss_win_input_toplevels && ss_win_input_view) {
        ss_win_iview cv;
        int32_t skip_rects[4 * WV_FRONT_MAX];
        int32_t child_rects[4 * WV_FRONT_MAX];
        unsigned ntop, k, nskip = 0, nc;

        if (!ss_win_input_view(c->hwnd, &cv) || !cv.live) {
            if (c->origin_known) {
                wv_close_destroyed(c);
                front_words[0] = -1;
            }
            return front_words;
        }
        if (!cv.visible) {
            wv_rect_push(front_words + 1, &n, WV_FRONT_MAX, fl, ft, fr, fb);
            front_words[0] = (int32_t)n;
            return front_words;
        }
        ntop = ss_win_input_toplevels(wv_top_hs, WV_TOPLVL_MAX);
        for (k = 0; k < ntop && n < WV_FRONT_MAX; k++) {
            ss_win_iview tv;
            ss_layered_info li;
            const ss_rsurf *s = NULL;
            int is_layered = 0, is_transparent;
            int32_t wx0, wy0, ww, wh, wx1, wy1;

            if (wv_top_hs[k] == cv.root) break;
            if (!ss_win_input_view(wv_top_hs[k], &tv) || !tv.live || !tv.visible) continue;
            if (ss_layered_query) is_layered = ss_layered_query(wv_top_hs[k], &li) != 0;
            if (ss_raster_surface_peek) s = ss_raster_surface_peek(tv.lid);
            wx0 = tv.ox;
            wy0 = tv.oy;
            ww = tv.cx;
            wh = tv.cy;
            if (s && s->bits && s->bpp == 32u && s->width > 0u && s->height > 0u) {
                if ((int32_t)s->width > ww) ww = (int32_t)s->width;
                if ((int32_t)s->height > wh) wh = (int32_t)s->height;
            }
            wx1 = wx0 + ww;
            wy1 = wy0 + wh;
            if (is_layered && (li.mode == SS_LAYER_NONE ||
                               ((li.mode == SS_LAYER_ULW || (li.mode == SS_LAYER_SLWA && (li.lwa_flags & SS_LWA_ALPHA))) && (li.alpha & 0xFFu) == 0u))) {
                wv_rect_push(skip_rects, &nskip, WV_FRONT_MAX, tv.ox, tv.oy, tv.ox + tv.cx, tv.oy + tv.cy);
                continue;
            }
            if (wx0 >= wx1 || wy0 >= wy1 || wx0 >= fr || wy0 >= fb || wx1 <= fl || wy1 <= ft) continue;
            is_transparent = (tv.exstyle & (SS_WS_EX_LAYERED | WV_WS_EX_TRANSPARENT)) == (SS_WS_EX_LAYERED | WV_WS_EX_TRANSPARENT);
            if (is_transparent) {
                wv_rect_push(skip_rects, &nskip, WV_FRONT_MAX, tv.ox, tv.oy, tv.ox + tv.cx, tv.oy + tv.cy);
                if (is_layered && li.mode == SS_LAYER_ULW && li.per_pixel && s != NULL) {
                    int32_t ol = 0, ot = 0, or_ = 0, ob = 0;
                    if (wv_scan_transparent_overlay(tv.lid, li.updates, s, li.alpha & 0xFFu, wx0, wy0, fl, ft, fr, fb, &ol, &ot, &or_, &ob)) {
                        wv_rect_push(front_words + 1, &n, WV_FRONT_MAX, ol, ot, or_, ob);
                    }
                }
                continue;
            }
            wv_rect_push(front_words + 1, &n, WV_FRONT_MAX, wx0, wy0, wx1, wy1);
        }
        if (ss_win_front_rects && n < WV_FRONT_MAX) {
            nc = ss_win_front_rects(c->hwnd, fl, ft, fr, fb, child_rects, WV_FRONT_MAX);
            for (k = 0; k < nc && n < WV_FRONT_MAX; k++) {
                int32_t cl = child_rects[4u * k], ct = child_rects[4u * k + 1u], cr = child_rects[4u * k + 2u], cb = child_rects[4u * k + 3u];
                if (cl >= fr || ct >= fb || cr <= fl || cb <= ft) continue;
                if (wv_rect_has(skip_rects, nskip, cl, ct, cr, cb)) continue;
                wv_rect_push(front_words + 1, &n, WV_FRONT_MAX, cl, ct, cr, cb);
            }
        }
        front_words[0] = (int32_t)n;
        return front_words;
    }

    if (!ss_win_front_rects) return front_words;
    n = ss_win_front_rects(c->hwnd, fl, ft, fr, fb, front_words + 1, WV_FRONT_MAX);
    front_words[0] = (int32_t)n;
    return front_words;
}
