/* Decision 0141 (PROVISIONAL): what the browser front end (app/) reads from the engine while it is idle, in ONE read-only call. Nothing in it moves a state of the engine; it only copies:
 * the cursor SetCursor set last (so the page can show the cursor the guest chose), the pointer, the number of input events not yet turned into messages, and the live top-level windows in z-order
 * (top first) with the facts the page needs to lay them out (position, size, visible, enabled, owner, the active / focus / capture window). The pixels are not here (they are in the surface table of
 * harness/sigengine_surface.c). The structure is read by JS from the linear memory as little-endian 32-bit words; app/src/engine/appview.ts is the reader and app/test/unit/appview.test.ts pins the layout. */
#ifndef SS_APPVIEW_H
#define SS_APPVIEW_H

#include <stdint.h>

#define SS_AV_MAGIC 0x50414c46u       /* "FLAP" as bytes 'F' 'L' 'A' 'P' */
#define SS_AV_VERSION 1u
#define SS_AV_MAX_WINDOWS 32u
#define SS_AV_CLASS_BYTES 32u
#define SS_AV_TITLE_BYTES 128u

/* flags of a window */
#define SS_AV_W_VISIBLE 0x1u          /* the window and its parents have WS_VISIBLE and it is not minimised */
#define SS_AV_W_ENABLED 0x2u          /* it is not disabled (a disabled window drops mouse input: S-disabled-drops of decision 0136) */
#define SS_AV_W_TOPMOST 0x4u          /* WS_EX_TOPMOST */
#define SS_AV_W_ACTIVE 0x8u           /* the active window of the foreground thread */
#define SS_AV_W_FOCUS 0x10u           /* it holds the keyboard focus (or contains the focus window) */
#define SS_AV_W_CAPTURE 0x20u         /* it holds (or contains the window that holds) the mouse capture */

typedef struct {
    uint32_t lid, hwnd, flags, owner_lid;
    int32_t x, y, width, height;
    uint32_t style, exstyle, thread, reserved;
    char cls[SS_AV_CLASS_BYTES];
    char title[SS_AV_TITLE_BYTES];
} ss_av_window;                       /* 208 bytes */

typedef struct {
    uint32_t magic, version, entry_size, max_windows;
    uint32_t seq;                      /* +1 on every poll that found anything different from the poll before */
    uint32_t cursor;                   /* the low 32 bits of the handle SetCursor set last, 0 = none (the handles are below 2 GiB: ss_cursor.h) */
    uint32_t cursor_idc;               /* the IDC_* identifier when the handle is a standard cursor of LoadCursorW / LoadImageW(NULL, ...), else 0 */
    uint32_t cursor_shared;            /* 1 when the handle is a cursor loaded from a module (ss_cursor_is_shared_handle) and not a standard one */
    int32_t pointer_x, pointer_y;      /* the pointer on the virtual screen (what GetCursorPos answers) */
    uint32_t pending_events;           /* raw input events queued by the host and not yet turned into messages */
    uint32_t n_windows;
    uint32_t screen_w, screen_h;       /* decision 0212: the size of the virtual screen the guest is told (ss_screen.h); 0 in a build older than this field: the page then takes 1920 x 1080 */
    uint32_t cursor_made;              /* #1390: 1 when the handle is an icon or a cursor the guest made itself (CreateIconIndirect, ss_gdi.c: SS_GDI_KIND_ICONCUR), else 0 */
    uint32_t cursor_shown;             /* Issue #2252: 1 when the guest's cursor is displayed (the display count of ShowCursor is 0 or more), 0 when it is hidden (a drag such as FL's knob drag) */
    uint32_t reserved[1];
    ss_av_window windows[SS_AV_MAX_WINDOWS];
} ss_av_state;

/* Fills the state and returns its address (always the same). Exported to JS in the browser build. */
const ss_av_state *ss_av_poll(void);

/* Decision 0260 (PROVISIONAL), #1392: the picture of a cursor that the guest loaded from a module or made with CreateIconIndirect (ss_cursor.h ss_cursor_pic), for the page, which shows it with CSS
 * cursor: url(...). The worker asks for each handle that an osstate names (ss_cursor_picture_poll). All fields are little-endian 32-bit words in linear memory (app/src/engine/cursor-picture.ts reads them; app/test/unit/
 * cursor-picture.test.ts pins the offsets to the static asserts of ss_appview.c). ok 0: no picture, and why holds the reason. named: 1 a resource loaded by name, 0 by ordinal, 2 made by
 * CreateIconIndirect. alpha: 1 when the picture is drawn with the alpha bytes (ss_cursor.h). rgba_addr: the address of width * height * 4 bytes; raw_addr: for a made cursor the address of
 * width * height * 6 bytes (ss_cursor.h), else 0 (both valid until the next call). */
#define SS_CP_MAGIC 0x50434c46u       /* "FLCP" as bytes 'F' 'L' 'C' 'P' */
typedef struct {
    uint32_t magic, ok, handle, width, height, hot_x, hot_y, cursor_id;   /* offsets 0 .. 31 */
    uint32_t named, ordinal, invert, alpha, transparent, opaque, rgba_addr, raw_addr;   /* offsets 32 .. 63 */
    char name[64];                     /* offset 64: the group's name when named is 1 (ASCII, NUL terminated) */
    char why[128];                     /* offset 128: the reason when ok is 0 (ASCII, NUL terminated) */
} ss_cursor_pic_state;                /* 256 bytes */

const ss_cursor_pic_state *ss_cursor_picture_poll(uint32_t handle);

#endif
