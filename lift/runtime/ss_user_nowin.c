/* user32 answers that need no window (docs/decisions/0030-apis-a9-a10.md). Every rule below is from the
 * Microsoft Learn page named in the comment; what a page leaves open stops the run through ss_stop (ss_env.h). */
#include <stdint.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_user_nowin.h"

/* ---- Case conversion and CharNextW ---- */
#define SS_UNW_SINGLE_CHAR_LIMIT UINT64_C(0x10000)

/* Decision 0209 (crash1): the case table of the Unicode Character Database, file system rules (ss_crash1_lcmap.c; the same table as LCMapStringW, which Wine's CharUpperW / CharLowerW and LCMapStringW share). Weak: a link without that
 * file behaves as before (a unit of 0x80 or above stops by name). */
extern uint32_t ss_crash1_case(uint32_t cp, int upper, int linguistic) __attribute__((weak));

static uint16_t ss_unw_conv(uint16_t c, int up)
{
    if (c >= 0x80 && ss_crash1_case != NULL) return (uint16_t)ss_crash1_case(c, up, 0);
    if (up) return (c >= 'a' && c <= 'z') ? (uint16_t)(c - 32) : c;
    return (c >= 'A' && c <= 'Z') ? (uint16_t)(c + 32) : c;
}

/* Decision 0191 (PROVISIONAL; decision 0284: no longer opt-in; wall ia2-W25): a unit of the Private Use Area U+E000..U+F8FF is not changed (Microsoft's Windows 8 Upper Case Mapping Table lists none of them: see ss_locale.c). */
static void ss_unw_need_ascii(const char *api, uint16_t c)
{
    if (c >= 0xE000u && c <= 0xF8FFu) return;
    if (c >= 0x80 && ss_crash1_case == NULL) ss_stop(api, "UTF-16 unit of 0x80 or above: the page gives no case table for it");
}

/* MSDN CharLowerW, CharUpperW: a string is converted in place and the pointer is returned; when the high-order
 * word of the argument is zero the low-order word is one character and the converted character is returned (high
 * word zero). "There is no indication of success or failure." Mapping i <-> I is the same in every locale (the
 * pages' Turkish and Azerbaijani note), so ASCII needs no locale. The 64-bit reading of "high-order word is
 * zero" is: every bit above bit 15 is zero (inference). */
static void ss_unw_char(const char *api, int up)
{
    uint64_t p = R[1];

    if (p < SS_UNW_SINGLE_CHAR_LIMIT) {
        uint16_t c = (uint16_t)p;
        ss_unw_need_ascii(api, c);
        R[0] = ss_unw_conv(c, up);
        return;
    }
    {
        uint64_t i;
        for (i = 0;; i++) {
            uint16_t c = (uint16_t)ss_ld(p + 2u * i, 2);
            if (c == 0) break;
            ss_unw_need_ascii(api, c);
        }
        for (i = 0;; i++) {
            uint16_t c = (uint16_t)ss_ld(p + 2u * i, 2);
            if (c == 0) break;
            ss_st(p + 2u * i, 2, ss_unw_conv(c, up));
        }
    }
    R[0] = p;
}

void ss_imp_CharLowerW(void) { ss_unw_char("CharLowerW", 0); }
void ss_imp_CharUpperW(void) { ss_unw_char("CharUpperW", 1); }

/* MSDN CharLowerBuffW, CharUpperBuffW: converts cchLength characters of lpsz, "even if one or more characters are
 * null characters"; returns the number of characters processed (cchLength). With cchLength 0 no character is
 * examined and 0 is returned (inference from "examines the number of characters indicated by cchLength"). A NULL
 * buffer with a positive length is not described, so it stops. */
static void ss_unw_buf(const char *api, int up)
{
    uint64_t p = R[1];
    uint32_t n = (uint32_t)R[2], i;

    if (n == 0) { R[0] = 0; return; }
    if (p == 0) ss_stop(api, "lpsz is NULL with cchLength > 0 (not described by the page)");
    for (i = 0; i < n; i++) ss_unw_need_ascii(api, (uint16_t)ss_ld(p + 2u * i, 2));
    for (i = 0; i < n; i++) ss_st(p + 2u * i, 2, ss_unw_conv((uint16_t)ss_ld(p + 2u * i, 2), up));
    R[0] = n;
}

void ss_imp_CharLowerBuffW(void) { ss_unw_buf("CharLowerBuffW", 0); }
void ss_imp_CharUpperBuffW(void) { ss_unw_buf("CharUpperBuffW", 1); }

/* MSDN CharNextW: a pointer to the next character, or to the terminating NUL at the end of the string; a pointer
 * to the NUL is returned unchanged. Advances over UTF-16 surrogate pairs (4 bytes) and single BMP units (2 bytes)
 * without aborting on non-ASCII or CR LF. */
void ss_imp_CharNextW(void)
{
    uint64_t p = R[1];
    uint16_t c0, c1;

    if (p == 0) { R[0] = 0; return; }
    c0 = (uint16_t)ss_ld(p, 2);
    if (c0 == 0) { R[0] = p; return; }
    if (c0 >= 0xD800u && c0 <= 0xDBFFu) {
        c1 = (uint16_t)ss_ld(p + 2u, 2);
        if (c1 >= 0xDC00u && c1 <= 0xDFFFu) {
            R[0] = p + 4u;
            return;
        }
    }
    R[0] = p + 2u;
}

/* ---- RECT (MSDN RECT: four LONG: left, top, right, bottom) ---- */
#define SS_UNW_RECT_SIZE 16u

typedef struct { int32_t l, t, r, b; } ss_unw_rect;

static uint64_t ss_unw_need(const char *api, uint64_t p, const char *what)
{
    if (p == 0) ss_stop(api, what);
    return p;
}

_Static_assert(sizeof(ss_unw_rect) == SS_UNW_RECT_SIZE, "RECT must be 16 bytes");

static inline ss_unw_rect ss_unw_get(uint64_t p)
{
    ss_unw_rect q;
    const void *src = (const void *)ss_addr(p, SS_UNW_RECT_SIZE, 0);

    if (__builtin_expect(((p + 12u) >> 32) != 0u, 0)) (void)ss_addr(p + 12u, 4u, 0);
    memcpy(&q, src, SS_UNW_RECT_SIZE);
    return q;
}

static inline void ss_unw_put(uint64_t p, ss_unw_rect q)
{
    void *dst = (void *)ss_addr(p, SS_UNW_RECT_SIZE, 1);

    if (__builtin_expect(((p + 12u) >> 32) != 0u, 0)) (void)ss_addr(p + 12u, 4u, 1);
    memcpy(dst, &q, SS_UNW_RECT_SIZE);
}

/* MSDN IsRectEmpty: empty means right <= left or bottom <= top. */
static int ss_unw_empty(ss_unw_rect q) { return q.r <= q.l || q.b <= q.t; }

/* MSDN SetRect: the four members are assigned; nonzero on success. A NULL pointer is not described: stop. */
void ss_imp_SetRect(void)
{
    uint64_t p = ss_unw_need("SetRect", R[1], "lprc is NULL (not described by the page)");
    ss_unw_rect q;

    q.l = (int32_t)(uint32_t)R[2];
    q.t = (int32_t)(uint32_t)R[8];
    q.r = (int32_t)(uint32_t)R[9];
    q.b = (int32_t)(uint32_t)ss_arg(5);
    ss_unw_put(p, q);
    R[0] = 1;
}

/* MSDN SetRectEmpty: all four members are set to zero; nonzero on success. A NULL pointer is not described: stop. */
void ss_imp_SetRectEmpty(void)
{
    uint64_t p = ss_unw_need("SetRectEmpty", R[1], "lprc is NULL (not described by the page)");
    ss_unw_rect q = { 0, 0, 0, 0 };

    ss_unw_put(p, q);
    R[0] = 1;
}

/* MSDN IntersectRect: lprcDst "cannot be NULL"; the intersection goes to lprcDst; when the rectangles do not
 * intersect "an empty rectangle (all coordinates set to zero)" is stored and the result is zero; else nonzero.
 * The intersection is max of the lefts and tops, min of the rights and bottoms; it has an area only when both
 * sources have one, so an empty source gives the empty result (no case is left to the page). Both sources are read
 * before dst is written (the closure passes dst == source). */
void ss_imp_IntersectRect(void)
{
    static const char *api = "IntersectRect";
    uint64_t pd = R[1], pa = R[2], pb = R[8];
    ss_unw_rect a, b, q;
    int empty;

    if (__builtin_expect((pd == 0) | (pa == 0) | (pb == 0), 0)) {
        pd = ss_unw_need(api, pd, "lprcDst is NULL (the page: cannot be NULL)");
        pa = ss_unw_need(api, pa, "lprcSrc1 is NULL (not described by the page)");
        pb = ss_unw_need(api, pb, "lprcSrc2 is NULL (not described by the page)");
    }
    if (__builtin_expect(((pd | pa | pb | (pd + 12u) | (pa + 12u) | (pb + 12u)) >> 32) == 0u, 1)) {
        memcpy(&a, (const void *)(uintptr_t)pa, SS_UNW_RECT_SIZE);
        memcpy(&b, (const void *)(uintptr_t)pb, SS_UNW_RECT_SIZE);
    } else {
        a = ss_unw_get(pa);
        b = ss_unw_get(pb);
    }
    q.l = a.l > b.l ? a.l : b.l;
    q.t = a.t > b.t ? a.t : b.t;
    q.r = a.r < b.r ? a.r : b.r;
    q.b = a.b < b.b ? a.b : b.b;
    empty = ss_unw_empty(q);
    if (empty) q.l = q.t = q.r = q.b = 0;
    if (__builtin_expect(((pd | (pd + 12u)) >> 32) == 0u, 1)) {
        memcpy((void *)(uintptr_t)pd, &q, SS_UNW_RECT_SIZE);
    } else {
        ss_unw_put(pd, q);
    }
    R[0] = empty ? 0u : 1u;
}

/* MSDN UnionRect: the smallest rectangle containing both sources; "the system ignores the dimensions of an empty
 * rectangle"; nonzero when the result is nonempty. One empty source: the result is the other source. Both empty:
 * the page does not say what is stored: (0, 0, 0, 0) and zero (decision 0144, S-g8a-unionrect-empty; it stopped before). */
void ss_imp_UnionRect(void)
{
    static const char *api = "UnionRect";
    uint64_t pd = ss_unw_need(api, R[1], "lprcDst is NULL (not described by the page)");
    uint64_t pa = ss_unw_need(api, R[2], "lprcSrc1 is NULL (not described by the page)");
    uint64_t pb = ss_unw_need(api, R[8], "lprcSrc2 is NULL (not described by the page)");
    ss_unw_rect a = ss_unw_get(pa), b = ss_unw_get(pb), q;
    int ea = ss_unw_empty(a), eb = ss_unw_empty(b);

    if (ea && eb) {
        /* Decision 0144 (wall 2, S-g8a-unionrect-empty, a choice without a source in the Learn page: "If the specified structure does not contain a nonempty rectangle, the return value is zero" and
         * nothing about lprcDst): the empty rectangle (0, 0, 0, 0), the same value IntersectRect above stores for an empty result, and zero. */
        q.l = q.t = q.r = q.b = 0;
        ss_unw_put(pd, q);
        R[0] = 0;
        return;
    }
    if (ea) q = b;
    else if (eb) q = a;
    else {
        q.l = a.l < b.l ? a.l : b.l;
        q.t = a.t < b.t ? a.t : b.t;
        q.r = a.r > b.r ? a.r : b.r;
        q.b = a.b > b.b ? a.b : b.b;
    }
    ss_unw_put(pd, q);
    R[0] = 1;
}

/* MSDN OffsetRect: the rectangle moves by dx and dy; nonzero on success. The page names no failing case and says
 * nothing about a coordinate that leaves the 32-bit range, so a NULL pointer and an overflow stop. */
void ss_imp_OffsetRect(void)
{
    static const char *api = "OffsetRect";
    uint64_t p = ss_unw_need(api, R[1], "lprc is NULL (not described by the page)");
    int32_t dx = (int32_t)(uint32_t)R[2], dy = (int32_t)(uint32_t)R[8];
    ss_unw_rect q = ss_unw_get(p), o;

    if (__builtin_add_overflow(q.l, dx, &o.l) || __builtin_add_overflow(q.r, dx, &o.r) ||
        __builtin_add_overflow(q.t, dy, &o.t) || __builtin_add_overflow(q.b, dy, &o.b))
        ss_stop(api, "a coordinate leaves the 32-bit range (not described by the page)");
    ss_unw_put(p, o);
    R[0] = 1;
}

/* user32!InflateRect: BOOL f(LPRECT lprc rcx, int dx edx, int dy r8d) (decision 0126, PROVISIONAL, wall 98). Learn: "adds -dx units to the left end and dx to the right end of the rectangle and -dy units to the top and dy to the
 * bottom. The dx and dy parameters are signed values"; nonzero on success, zero on failure (no failing case is named). A NULL lprc and a coordinate that leaves the 32-bit range stop (the page says neither). A rectangle that
 * becomes empty or inverted is stored as the arithmetic gives it (the page says nothing else: a reading). */
void ss_imp_InflateRect(void)
{
    static const char *api = "InflateRect";
    uint64_t p = ss_unw_need(api, R[1], "lprc is NULL (not described by the page)");
    int32_t dx = (int32_t)(uint32_t)R[2], dy = (int32_t)(uint32_t)R[8];
    ss_unw_rect q = ss_unw_get(p), o;

    if (__builtin_sub_overflow(q.l, dx, &o.l) || __builtin_add_overflow(q.r, dx, &o.r) || __builtin_sub_overflow(q.t, dy, &o.t) || __builtin_add_overflow(q.b, dy, &o.b))
        ss_stop(api, "a coordinate leaves the 32-bit range (not described by the page)");
    ss_unw_put(p, o);
    R[0] = 1;
}

/* user32!EqualRect: BOOL f(const RECT *lprc1 rcx, const RECT *lprc2 rdx). Learn: nonzero when "the two rectangles are identical" by "comparing the coordinates of their upper-left and lower-right corners"; "does not treat empty
 * rectangles as equal if their coordinates are different". A NULL pointer stops (not described). */
void ss_imp_EqualRect(void)
{
    static const char *api = "EqualRect";
    uint64_t pa = ss_unw_need(api, R[1], "lprc1 is NULL (not described by the page)");
    uint64_t pb = ss_unw_need(api, R[2], "lprc2 is NULL (not described by the page)");
    ss_unw_rect a = ss_unw_get(pa), b = ss_unw_get(pb);

    R[0] = a.l == b.l && a.t == b.t && a.r == b.r && a.b == b.b;
}

/* user32!PtInRect: BOOL f(const RECT *lprc rcx, POINT pt rdx). POINT (two LONGs, 8 bytes) is passed by value in rdx (x in the low dword, y in the high dword: the x64 convention for an 8-byte aggregate). Learn: "A point is within
 * a rectangle if it lies on the left or top side or is within all four sides. A point on the right or bottom side is considered outside the rectangle"; "If the rectangle is not normalized, a point is never considered inside of the
 * rectangle" (right > left and bottom > top are required). A NULL lprc stops (not described). */
void ss_imp_PtInRect(void)
{
    static const char *api = "PtInRect";
    uint64_t p = ss_unw_need(api, R[1], "lprc is NULL (not described by the page)");
    ss_unw_rect q = ss_unw_get(p);
    int32_t x = (int32_t)(uint32_t)R[2], y = (int32_t)(uint32_t)(R[2] >> 32);

    R[0] = (q.r > q.l && q.b > q.t && x >= q.l && x < q.r && y >= q.t && y < q.b) ? 1u : 0u;
}

/* user32!SubtractRect: BOOL f(LPRECT lprcDst rcx, const RECT *lprcSrc1 rdx, const RECT *lprcSrc2 r8). Learn: "the resulting rectangle is the bounding box of the geometric difference"; it subtracts "only ... when the rectangles
 * intersect completely in either the x- or y-direction": (10,10,100,100) minus (50,50,150,150) is (10,10,100,100); (10,10,100,100) minus (50,10,150,150) is (10,10,50,100). Return value: zero when the resulting rectangle is empty,
 * nonzero otherwise. Reading: src2 is clipped to src1 first; when the clipped src2 covers src1 completely in y (top <= src1.top and bottom >= src1.bottom) the x range of src1 loses the covered part if the covered part touches an
 * edge (left <= src1.left: the left edge moves to src2.right; right >= src1.right: the right edge moves to src2.left; both: the result is empty); the same with the roles of x and y exchanged; otherwise (and when src2 does not
 * intersect src1) the result is src1. An empty src1 or src2 gives src1 (a reading: nothing to subtract). A result that is empty is stored as the arithmetic gives it, with the return value 0 (the page names no stored value).
 * S-subtractrect-reading: the rule for a covered strip in the middle (the difference is not a rectangle: the bounding box is src1) is the page's "bounding box of the geometric difference"; the case of both edges covered gives the
 * empty rectangle (left = right of the clipped bounds), a reading. NULL pointers stop. */
void ss_imp_SubtractRect(void)
{
    static const char *api = "SubtractRect";
    uint64_t pd = ss_unw_need(api, R[1], "lprcDst is NULL (not described by the page)");
    uint64_t pa = ss_unw_need(api, R[2], "lprcSrc1 is NULL (not described by the page)");
    uint64_t pb = ss_unw_need(api, R[8], "lprcSrc2 is NULL (not described by the page)");
    ss_unw_rect a = ss_unw_get(pa), b = ss_unw_get(pb), c, q = a;

    if (!ss_unw_empty(a) && !ss_unw_empty(b)) {
        c.l = a.l > b.l ? a.l : b.l;
        c.t = a.t > b.t ? a.t : b.t;
        c.r = a.r < b.r ? a.r : b.r;
        c.b = a.b < b.b ? a.b : b.b;
        if (!ss_unw_empty(c)) {
            if (c.t <= a.t && c.b >= a.b) {          /* covers a completely in y: a strip of the x range may go */
                if (c.l <= a.l && c.r >= a.r) q.r = q.l;
                else if (c.l <= a.l) q.l = c.r;
                else if (c.r >= a.r) q.r = c.l;
            } else if (c.l <= a.l && c.r >= a.r) {   /* covers a completely in x: a strip of the y range may go */
                if (c.t <= a.t && c.b >= a.b) q.b = q.t;
                else if (c.t <= a.t) q.t = c.b;
                else if (c.b >= a.b) q.b = c.t;
            }
        }
    }
    ss_unw_put(pd, q);
    R[0] = ss_unw_empty(q) ? 0u : 1u;
}

/* ---- Registered window messages and clipboard formats ----
 * One counter hands out the values, so a message and a clipboard format never share a value. Each API keeps its
 * own name table: the pages do not say whether the two share the name space (setting of this environment). */
#define SS_UNW_KIND_MESSAGE   0u
#define SS_UNW_KIND_CLIPBOARD 1u

typedef struct {
    uint16_t *name;
    uint16_t len;
    uint8_t kind;
} ss_unw_reg;

static ss_unw_reg *ss_unw_regs;
static uint32_t ss_unw_nregs;

static uint16_t *ss_unw_read_name(const char *api, uint64_t p, uint16_t *len)
{
    uint16_t buf[SS_UNW_NAME_MAX + 1];
    uint16_t *copy;
    size_t n, i;

    if (p == 0) ss_stop(api, "name is NULL (not described by the page)");
    n = ss_w_read(api, p, buf, SS_UNW_NAME_MAX + 1);
    if (n == 0) ss_stop(api, "empty name (not described by the page)");
    for (i = 0; i < n; i++)
        if (buf[i] >= 0x80) ss_stop(api, "name has a unit of 0x80 or above: its case folding is not given by the pages");
    copy = malloc((n + 1) * sizeof *copy);
    if (!copy) ss_stop(api, "out of memory");
    memcpy(copy, buf, (n + 1) * sizeof *copy);
    *len = (uint16_t)n;
    return copy;
}

static uint32_t ss_unw_register(const char *api, unsigned kind)
{
    uint16_t len;
    uint16_t *name = ss_unw_read_name(api, R[1], &len);
    uint32_t i;

    for (i = 0; i < ss_unw_nregs; i++) {
        ss_unw_reg *e = &ss_unw_regs[i];
        if (e->kind != kind || ss_w_icmp(e->name, e->len, name, len) != 0) continue;
        /* RegisterClipboardFormat: "the format name comparison is case-insensitive". RegisterWindowMessage: the
         * page says only "the same message string"; a name equal only up to case is not decided by it. */
        if (kind == SS_UNW_KIND_MESSAGE && memcmp(e->name, name, (size_t)len * sizeof *name) != 0)
            ss_stop(api, "a name equal to a registered one except for case: the page does not say if it is the same message");
        free(name);
        return SS_UNW_REG_FIRST + i;
    }
    if (ss_unw_nregs >= SS_UNW_REG_MAX) ss_stop(api, "all identifiers 0xC000 through 0xFFFF are in use (the page names no error code)");
    if (!ss_unw_regs) {
        ss_unw_regs = calloc(SS_UNW_REG_MAX, sizeof *ss_unw_regs);
        if (!ss_unw_regs) ss_stop(api, "out of memory");
    }
    ss_unw_regs[ss_unw_nregs].name = name;
    ss_unw_regs[ss_unw_nregs].len = len;
    ss_unw_regs[ss_unw_nregs].kind = (uint8_t)kind;
    return SS_UNW_REG_FIRST + ss_unw_nregs++;
}

/* MSDN RegisterWindowMessageW: a message identifier in 0xC000 through 0xFFFF; the same string gives the same value
 * (the page: "If two different applications register the same message string, the applications return the same
 * message value"). */
void ss_imp_RegisterWindowMessageW(void) { R[0] = ss_unw_register("RegisterWindowMessageW", SS_UNW_KIND_MESSAGE); }

/* MSDN RegisterClipboardFormatW: values 0xC000 through 0xFFFF; an existing name (compared without case) returns
 * the existing identifier. */
void ss_imp_RegisterClipboardFormatW(void) { R[0] = ss_unw_register("RegisterClipboardFormatW", SS_UNW_KIND_CLIPBOARD); }

/* MSDN GetClipboardFormatNameW: the length of the name copied; zero when the format does not exist or is
 * predefined (the last-error code is not named by the page: ERROR_INVALID_PARAMETER is a runtime choice, an
 * "assumption"). The page says an over-long name is truncated but not whether cchMaxCount counts the NUL, so only
 * a name that fits under both readings (length + 1 <= cchMaxCount) is answered. A value that this runtime handed
 * out through RegisterWindowMessageW is not described as a clipboard format: it stops. */
void ss_imp_GetClipboardFormatNameW(void)
{
    static const char *api = "GetClipboardFormatNameW";
    uint32_t fmt = (uint32_t)R[1];
    uint64_t out = R[2];
    int32_t cch = (int32_t)(uint32_t)R[8];

    if (out == 0) ss_stop(api, "lpszFormatName is NULL (not described by the page)");
    if (cch <= 0) ss_stop(api, "cchMaxCount is not positive (not described by the page)");
    if (fmt >= SS_UNW_REG_FIRST && fmt <= SS_UNW_REG_LAST && fmt - SS_UNW_REG_FIRST < ss_unw_nregs) {
        ss_unw_reg *e = &ss_unw_regs[fmt - SS_UNW_REG_FIRST];

        if (e->kind != SS_UNW_KIND_CLIPBOARD)
            ss_stop(api, "the value is a registered window message: the page does not say it is visible as a clipboard format");
        if ((uint32_t)e->len + 1u > (uint32_t)cch)
            ss_stop(api, "the name does not fit: the page does not say if cchMaxCount counts the terminating NUL");
        ss_w_write(out, e->name, (size_t)e->len + 1);
        R[0] = e->len;
        return;
    }
    ss_set_last_error(SS_W32_ERR_INVALID_PARAMETER);
    R[0] = 0;
}
