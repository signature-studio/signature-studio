/* Decision 0209 (crash1): user32's menu family. See ss_crash1_menu.h for the pages and for what is Wine's reading. */
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_win.h"
#include "ss_crash1_menu.h"

#define MF_GRAYED 0x1u
#define MF_DISABLED 0x2u
#define MF_BITMAP 0x4u
#define MF_CHECKED 0x8u
#define MF_POPUP 0x10u
#define MF_OWNERDRAW 0x100u
#define MF_BYPOSITION 0x400u
#define MF_SEPARATOR 0x800u
#define MF_DEFAULT 0x1000u
#define MF_HELP 0x4000u
#define MF_MOUSESELECT 0x8000u
#define MIIM_STATE 0x1u
#define MIIM_ID 0x2u
#define MIIM_SUBMENU 0x4u
#define MIIM_CHECKMARKS 0x8u
#define MIIM_TYPE 0x10u
#define MIIM_DATA 0x20u
#define MIIM_STRING 0x40u
#define MIIM_BITMAP 0x80u
#define MIIM_FTYPE 0x100u
#define TYPE_MII_MASK (0x4u | 0x100u | 0x800u | 0x20u | 0x40u | 0x200u | 0x2000u | 0x4000u)   /* MFT_BITMAP OWNERDRAW SEPARATOR MENUBARBREAK MENUBREAK RADIOCHECK RIGHTORDER RIGHTJUSTIFY (MFT_STRING is 0) */
#define TYPE_MASK (TYPE_MII_MASK | MF_POPUP | 0x2000u)
#define STATE_MASK (~TYPE_MASK)
#define STATE_MII_MASK (STATE_MASK & ~(MF_BYPOSITION | MF_MOUSESELECT))
#define IS_STRING_ITEM(f) (((f) & (0x4u | 0x100u | 0x800u)) == 0)
#define MENU_DEPTH_MAX 30u   /* MAXMENUDEPTH of win32u/menu.c */
#define MENU_TEXT_MAX 4096u
#define MII_SIZE 80u       /* MENUITEMINFOW on x64 */
#define MII_SIZE_OLD 72u   /* without hbmpItem */
#define MI_SIZE 40u        /* MENUINFO on x64 */
#define MIM_MAXHEIGHT 0x1u
#define MIM_BACKGROUND 0x2u
#define MIM_HELPID 0x4u
#define MIM_MENUDATA 0x8u
#define MIM_STYLE 0x10u
#define MIM_APPLYTOSUBMENUS 0x80000000u
#define SS_ERROR_INVALID_PARAMETER 87u

typedef struct { uint32_t type, state, id; uint64_t sub, chk, unchk, data, bmp; uint16_t *text; } ss_mitem;
/* MENUINFO of a menu: the values SetMenuInfo gave (nothing displays a menu, so they are kept and not shown) */
typedef struct { uint32_t style, max_height, help_id; uint64_t back, data; } ss_minfo;
typedef struct { int live; uint32_t flags; ss_mitem *items; uint32_t n; ss_minfo info; } ss_menu;
/* MENUITEMINFOW in local form */
typedef struct { uint32_t cbSize, mask, type, state, id; uint64_t sub, chk, unchk, data, typedata; uint32_t cch; uint64_t bmp; } ss_mii;

static ss_menu **mt;
static uint32_t mn, mcap;

static ss_menu *get_menu(uint64_t h, int seterr)
{
    uint64_t k;

    if (h > SS_CMENU_HANDLE_BASE && ((h - SS_CMENU_HANDLE_BASE) & 3u) == 0) {
        k = (h - SS_CMENU_HANDLE_BASE) / 4u - 1u;
        if (k < mn && mt[k]->live) return mt[k];
    }
    if (seterr) ss_set_last_error(SS_ERROR_INVALID_MENU_HANDLE);
    return NULL;
}

int ss_crash1_menu_owns(uint64_t h) { return get_menu(h, 0) != NULL; }

static uint64_t new_menu(uint32_t flags)
{
    ss_menu *m;

    if (mn >= SS_CMENU_MAX) ss_stop("CreateMenu", "more than 100000 menus were created (the handle region is full)");
    if (mn == mcap) {
        uint32_t nc = mcap ? mcap * 2u : 64u;
        ss_menu **p = realloc(mt, nc * sizeof *p);
        if (!p) ss_stop("CreateMenu", "out of memory");
        mt = p;
        mcap = nc;
    }
    m = calloc(1, sizeof *m);
    if (!m) ss_stop("CreateMenu", "out of memory");
    m->live = 1;
    m->flags = flags;
    mt[mn++] = m;
    return SS_CMENU_HANDLE_BASE + 4ull * mn;
}

/* ---- finding an item (win32u/menu.c find_menu_item): by position inside this menu, or by command id in this menu and, recursively, in the submenus of its popup items; a popup item whose own id matches is the fallback */
static int find_rec(ss_menu *m, uint32_t id, uint32_t flags, ss_menu **pm, uint32_t *ppos, unsigned depth)
{
    uint32_t i, fallback = 0xFFFFFFFFu;

    if (flags & MF_BYPOSITION) {
        if (id >= m->n) return 0;
        *pm = m;
        *ppos = id;
        return 1;
    }
    for (i = 0; i < m->n; i++) {
        ss_mitem *it = &m->items[i];
        if (it->type & MF_POPUP) {
            ss_menu *sub = depth < MENU_DEPTH_MAX ? get_menu(it->sub, 0) : NULL;
            if (sub && find_rec(sub, id, flags, pm, ppos, depth + 1u)) return 1;
            if (it->id == id) fallback = i;
        } else if (it->id == id) {
            *pm = m;
            *ppos = i;
            return 1;
        }
    }
    if (fallback != 0xFFFFFFFFu) {
        *pm = m;
        *ppos = fallback;
        return 1;
    }
    return 0;
}

static int find_item(uint64_t h, uint32_t id, uint32_t flags, ss_menu **pm, uint32_t *ppos)
{
    ss_menu *m = get_menu(h, 0);

    return m != NULL && find_rec(m, id, flags, pm, ppos, 0);
}

static void free_item_text(ss_mitem *it)
{
    free(it->text);
    it->text = NULL;
}

static void remove_at(ss_menu *m, uint32_t pos)
{
    free_item_text(&m->items[pos]);
    memmove(&m->items[pos], &m->items[pos + 1], (m->n - pos - 1u) * sizeof *m->items);
    m->n--;
}

static void destroy_menu(ss_menu *m, unsigned depth)
{
    uint32_t i;

    if (!m->live) return;
    m->live = 0;   /* the handle is invalid from now on, which also ends a loop in the hierarchy */
    for (i = 0; i < m->n; i++) {
        if ((m->items[i].type & MF_POPUP) && depth < MENU_DEPTH_MAX) {
            ss_menu *sub = get_menu(m->items[i].sub, 0);
            if (sub) destroy_menu(sub, depth + 1u);
        }
        free_item_text(&m->items[i]);
    }
    free(m->items);
    m->items = NULL;
    m->n = 0;
}

static unsigned menu_depth(ss_menu *m, unsigned depth)
{
    uint32_t i;
    unsigned best = depth;

    if (depth > MENU_DEPTH_MAX) return depth;
    for (i = 0; i < m->n && best <= MENU_DEPTH_MAX; i++) {   /* any item with a submenu handle counts, the POPUP type bit is not looked at (Wine) */
        ss_menu *sub = m->items[i].sub ? get_menu(m->items[i].sub, 0) : NULL;
        if (sub) {
            unsigned d = menu_depth(sub, depth + 1u);
            if (d > best) best = d;
        }
    }
    return best;
}

/* the text at guest address p (NUL-terminated UTF-16); NULL for p == 0 */
static uint16_t *read_text(const char *api, uint64_t p)
{
    size_t len = 0;

    if (p == 0) return NULL;
    return ss_w_read_alloc(api, p, MENU_TEXT_MAX, &len);
}

/* win32u/menu.c set_menu_item_info */
static int set_item_info(const char *api, ss_mitem *it, const ss_mii *info)
{
    if (info->mask & MIIM_FTYPE) {
        it->type &= ~TYPE_MII_MASK;
        it->type |= info->type & TYPE_MII_MASK;
    }
    if (info->mask & MIIM_STRING) {
        free_item_text(it);
        it->text = read_text(api, info->typedata);
    }
    if (info->mask & MIIM_STATE) it->state = info->state & STATE_MII_MASK;
    if (info->mask & MIIM_ID) it->id = info->id;
    if (info->mask & MIIM_SUBMENU) {
        it->sub = info->sub;
        if (it->sub) {
            ss_menu *sub = get_menu(it->sub, 0);
            if (!sub) {
                ss_set_last_error(87u);
                return 0;
            }
            if (menu_depth(sub, 0) > MENU_DEPTH_MAX) {
                it->sub = 0;
                return 0;
            }
            sub->flags |= MF_POPUP;
            it->type |= MF_POPUP;
        } else {
            it->type &= ~MF_POPUP;
        }
    }
    if (info->mask & MIIM_CHECKMARKS) {
        it->chk = info->chk;
        it->unchk = info->unchk;
    }
    if (info->mask & MIIM_DATA) it->data = info->data;
    if (info->mask & MIIM_BITMAP) it->bmp = info->bmp;
    if (!it->text && !(it->type & MF_OWNERDRAW) && !it->bmp) it->type |= MF_SEPARATOR;
    return 1;
}

/* user32/menu.c MENU_NormalizeMenuItemInfoStruct: the size (80, or 72 without hbmpItem), the bit combinations, MIIM_TYPE turned into MIIM_FTYPE / MIIM_STRING / MIIM_BITMAP. 0 with the last error set. */
static int read_mii(uint64_t p, ss_mii *o)
{
    uint32_t cb;

    memset(o, 0, sizeof *o);
    if (p == 0) {
        ss_set_last_error(87u);
        return 0;
    }
    cb = (uint32_t)ss_ld(p, 4);
    if (cb != MII_SIZE && cb != MII_SIZE_OLD) {
        ss_set_last_error(87u);
        return 0;
    }
    o->cbSize = MII_SIZE;
    o->mask = (uint32_t)ss_ld(p + 4, 4);
    o->type = (uint32_t)ss_ld(p + 8, 4);
    o->state = (uint32_t)ss_ld(p + 12, 4);
    o->id = (uint32_t)ss_ld(p + 16, 4);
    o->sub = ss_ld(p + 24, 8);
    o->chk = ss_ld(p + 32, 8);
    o->unchk = ss_ld(p + 40, 8);
    o->data = ss_ld(p + 48, 8);
    o->typedata = ss_ld(p + 56, 8);
    o->cch = (uint32_t)ss_ld(p + 64, 4);
    o->bmp = cb == MII_SIZE ? ss_ld(p + 72, 8) : 0;
    return 1;
}

static int normalize_mii(uint64_t p, ss_mii *o)
{
    if (!read_mii(p, o)) return 0;
    if (((o->mask & MIIM_TYPE) && (o->mask & (MIIM_STRING | MIIM_FTYPE | MIIM_BITMAP))) || ((o->mask & MIIM_FTYPE) && (o->type & 0x4u))) {
        ss_set_last_error(87u);
        return 0;
    }
    if (o->mask & MIIM_TYPE) {
        o->mask |= MIIM_FTYPE;
        if (IS_STRING_ITEM(o->type)) o->mask |= MIIM_STRING;
        else if (o->type & 0x4u) {
            o->mask |= MIIM_BITMAP;
            o->bmp = o->typedata & 0xFFFFu;
        }
    }
    return 1;
}

/* user32/menu.c MENU_mnu2mnuii */
static void mnu2mii(uint32_t flags, uint64_t id, uint64_t str, ss_mii *o)
{
    memset(o, 0, sizeof *o);
    o->cbSize = MII_SIZE;
    o->mask = MIIM_STATE | MIIM_ID | MIIM_FTYPE;
    if (IS_STRING_ITEM(flags)) {
        o->mask |= MIIM_STRING | MIIM_BITMAP;
        if (str == 0) flags |= MF_SEPARATOR;
        else {
            if ((uint16_t)ss_ld(str, 2) == '\b') {   /* an item that begins with a backspace is a help item */
                flags |= MF_HELP;
                str += 2;
            }
            o->typedata = str;
        }
    } else if (flags & 0x4u) {
        o->mask |= MIIM_BITMAP | MIIM_STRING;
        o->bmp = str;
    }
    if (flags & MF_OWNERDRAW) {
        o->mask |= MIIM_DATA;
        o->data = str;
    }
    if (flags & MF_POPUP) {   /* IsMenu(id): on a handle that is not a menu Wine (and, a reading, Windows) sets ERROR_INVALID_MENU_HANDLE although the insertion goes on, as a plain item */
        if (get_menu(id, 1)) {
            o->mask |= MIIM_SUBMENU;
            o->sub = id;
        }
    }
    if (flags & MF_SEPARATOR) flags |= MF_GRAYED | MF_DISABLED;
    o->state = flags & STATE_MII_MASK & ~MF_DEFAULT;
    o->type = flags & TYPE_MII_MASK;
    o->id = (uint32_t)id;
    o->mask |= MIIM_CHECKMARKS;
}

/* win32u/menu.c insert_menu_item + the InsertMenuItem case of NtUserThunkedMenuItemInfo */
static int insert_with(const char *api, uint64_t h, uint32_t id, uint32_t flags, const ss_mii *info)
{
    ss_menu *m;
    uint32_t pos;
    ss_mitem *ni;
    int ok;

    if (!find_item(h, id, flags, &m, &pos)) {
        m = get_menu(h, 0);
        if (!m) return 0;
        pos = m->n;
    }
    ni = realloc(m->items, (m->n + 1u) * sizeof *ni);
    if (!ni) ss_stop(api, "out of memory");
    m->items = ni;
    memmove(&ni[pos + 1], &ni[pos], (m->n - pos) * sizeof *ni);
    memset(&ni[pos], 0, sizeof *ni);
    m->n++;
    ok = set_item_info(api, &ni[pos], info);
    if (!ok) {
        /* Wine does `if (!ret) RemoveMenu(handle, pos, flags)` with the ARGUMENTS of the insertion: the item that is removed is the one that find_item finds for them (for an append at -1, none: the half-made item stays) */
        ss_menu *rm;
        uint32_t rp;
        if (find_item(h, id, flags, &rm, &rp)) remove_at(rm, rp);
    }
    return ok;
}

/* C-6 (#1310): every call of the menu family writes one line on stderr, menu-api: <API> <the arguments that matter> (a start-up makes few of them). */
void ss_imp_CreateMenu(void) { fprintf(stderr, "menu-api: CreateMenu\n"); R[0] = new_menu(0); }
void ss_imp_CreatePopupMenu(void) { fprintf(stderr, "menu-api: CreatePopupMenu\n"); R[0] = new_menu(MF_POPUP); }

void ss_imp_DestroyMenu(void)
{
    ss_menu *m = get_menu(R[1], 0);

    fprintf(stderr, "menu-api: DestroyMenu %#" PRIx64 "\n", R[1]);
    if (!m) {
        R[0] = 0;
        return;
    }
    destroy_menu(m, 0);
    R[0] = 1;
}

void ss_imp_InsertMenuW(void)
{
    ss_mii mii;
    uint32_t flags = (uint32_t)R[8];

    fprintf(stderr, "menu-api: InsertMenuW %#" PRIx64 " pos=%u flags=%#x id=%#" PRIx64 "\n", R[1], (uint32_t)R[2], flags, R[9]);
    mnu2mii(flags, R[9], ss_arg(5), &mii);
    R[0] = insert_with("InsertMenuW", R[1], (uint32_t)R[2], flags, &mii) ? 1u : 0u;
}

/* user32!AppendMenuW: BOOL f(HMENU hMenu rcx, UINT uFlags rdx, UINT_PTR uIDNewItem r8, LPCWSTR lpNewItem r9). Learn: the item is added at the
 * end. user32/menu.c AppendMenuW is InsertMenuW at position -1 with MF_BYPOSITION (the position -1 is past the last item: find_rec answers
 * "not found" for it, so insert_with appends). The item text is the W string at lpNewItem, read as InsertMenuW reads it. */
void ss_imp_AppendMenuW(void)
{
    ss_mii mii;
    uint32_t flags = (uint32_t)R[2] | MF_BYPOSITION;

    fprintf(stderr, "menu-api: AppendMenuW %#" PRIx64 " flags=%#x id=%#" PRIx64 "\n", R[1], (uint32_t)R[2], R[8]);
    mnu2mii(flags, R[8], R[9], &mii);
    R[0] = insert_with("AppendMenuW", R[1], 0xFFFFFFFFu, flags, &mii) ? 1u : 0u;
}

void ss_imp_InsertMenuItemW(void)
{
    ss_mii mii;
    uint64_t h = R[1], p = R[9];
    uint32_t item = (uint32_t)R[2], bypos = (uint32_t)R[8] != 0;

    fprintf(stderr, "menu-api: InsertMenuItemW %#" PRIx64 " item=%u bypos=%u\n", h, item, bypos);
    if (!normalize_mii(p, &mii)) {
        R[0] = 0;
        return;
    }
    R[0] = insert_with("InsertMenuItemW", h, item, bypos ? MF_BYPOSITION : 0u, &mii) ? 1u : 0u;
}

void ss_imp_SetMenuItemInfoW(void)
{
    ss_mii mii;
    ss_menu *m;
    uint32_t pos;
    uint64_t h = R[1], p = R[9];
    uint32_t item = (uint32_t)R[2], bypos = (uint32_t)R[8] != 0;

    fprintf(stderr, "menu-api: SetMenuItemInfoW %#" PRIx64 " item=%u bypos=%u\n", h, item, bypos);
    if (!normalize_mii(p, &mii)) {
        R[0] = 0;
        return;
    }
    if (!find_item(h, item, bypos ? MF_BYPOSITION : 0u, &m, &pos)) {
        R[0] = 0;
        return;
    }
    R[0] = set_item_info("SetMenuItemInfoW", &m->items[pos], &mii) ? 1u : 0u;
}

/* win32u/menu.c NtUserSetMenuInfo (UNOFFICIAL, Wine 10.0; the page names no error): the fields that fMask names are stored in the menu, and
 * MIM_APPLYTOSUBMENUS stores them in its submenus too, down to MENU_DEPTH_MAX levels. A cbSize that is not MENUINFO (40 on x64) or a NULL pointer
 * gives FALSE and ERROR_INVALID_PARAMETER. */
static void store_menu_info(ss_menu *m, uint32_t mask, const ss_minfo *in, uint32_t depth)
{
    uint32_t i;

    if (mask & MIM_STYLE) m->info.style = in->style;
    if (mask & MIM_MAXHEIGHT) m->info.max_height = in->max_height;
    if (mask & MIM_HELPID) m->info.help_id = in->help_id;
    if (mask & MIM_BACKGROUND) m->info.back = in->back;
    if (mask & MIM_MENUDATA) m->info.data = in->data;
    if (!(mask & MIM_APPLYTOSUBMENUS) || depth >= MENU_DEPTH_MAX) return;
    for (i = 0; i < m->n; i++) {
        ss_menu *sub;

        if (!(m->items[i].type & MF_POPUP)) continue;
        sub = get_menu(m->items[i].sub, 0);
        if (sub) store_menu_info(sub, mask, in, depth + 1);
    }
}

void ss_imp_SetMenuInfo(void)
{
    uint64_t h = R[1], p = R[2];
    ss_menu *m;
    ss_minfo in;
    uint32_t cb, mask;

    m = get_menu(h, 1);
    if (!m) {
        R[0] = 0;
        return;
    }
    cb = p == 0 ? 0u : (uint32_t)ss_ld(p, 4);
    if (cb != MI_SIZE) {
        ss_set_last_error(SS_ERROR_INVALID_PARAMETER);
        R[0] = 0;
        return;
    }
    mask = (uint32_t)ss_ld(p + 4, 4);
    in.style = (uint32_t)ss_ld(p + 8, 4);
    in.max_height = (uint32_t)ss_ld(p + 12, 4);
    in.back = ss_ld(p + 16, 8);
    in.help_id = (uint32_t)ss_ld(p + 24, 4);
    in.data = ss_ld(p + 32, 8);
    store_menu_info(m, mask, &in, 0);
    R[0] = 1;
}

/* win32u/menu.c get_menu_item_info for the unicode form; `io` is read and filled, strings go to the guest address io->typedata */
static int get_info(uint64_t h, uint32_t id, uint32_t flags, ss_mii *io)
{
    ss_menu *m;
    uint32_t pos;
    ss_mitem *it;

    if (!find_item(h, id, flags, &m, &pos)) {
        ss_set_last_error(SS_ERROR_MENU_ITEM_NOT_FOUND);   /* also for a handle that is not a menu (Wine) */
        return 0;
    }
    it = &m->items[pos];
    if (io->mask & MIIM_TYPE) {
        if (io->mask & (MIIM_STRING | MIIM_FTYPE | MIIM_BITMAP)) {
            ss_set_last_error(87u);
            return 0;
        }
        io->type = it->type & TYPE_MII_MASK;
        if (it->bmp && !(it->bmp >= 1 && it->bmp <= 11)) io->type |= 0x4u;   /* HBMMENU_* "magic" bitmaps are the values 1 to 11 */
        io->bmp = it->bmp;
        if (io->type & 0x4u) {
            io->typedata = it->bmp;
            io->cch = 0;
        } else if (io->type & (MF_OWNERDRAW | MF_SEPARATOR)) {
            io->typedata = 0;
            io->cch = 0;
        }
    }
    if (io->mask & (MIIM_TYPE | MIIM_STRING)) {
        if (!it->text) {
            if (io->typedata && io->cch) ss_st(io->typedata, 2, 0);
            io->cch = 0;
        } else {
            uint32_t len = 0, k;

            while (it->text[len]) len++;
            if (io->typedata && io->cch) {
                uint32_t n = len < io->cch - 1u ? len : io->cch - 1u;

                for (k = 0; k < n; k++) ss_st(io->typedata + 2u * k, 2, it->text[k]);
                ss_st(io->typedata + 2u * n, 2, 0);
                io->cch = io->cch <= len + 1u ? io->cch - 1u : len;
            } else {
                io->cch = len;
            }
        }
    }
    if (io->mask & MIIM_FTYPE) io->type = it->type & TYPE_MII_MASK;
    if (io->mask & MIIM_BITMAP) io->bmp = it->bmp;
    if (io->mask & MIIM_STATE) io->state = it->state & STATE_MII_MASK;
    if (io->mask & MIIM_ID) io->id = it->id;
    if (io->mask & MIIM_DATA) io->data = it->data;
    if (io->mask & MIIM_SUBMENU) io->sub = it->sub;
    else io->sub = 0;   /* hSubMenu is always cleared when not asked for */
    if (io->mask & MIIM_CHECKMARKS) {
        io->chk = it->chk;
        io->unchk = it->unchk;
    }
    return 1;
}

void ss_imp_GetMenuItemInfoW(void)
{
    ss_mii io;
    uint64_t h = R[1], p = R[9];
    uint32_t item = (uint32_t)R[2], bypos = (uint32_t)R[8] != 0;

    uint32_t cb = p ? (uint32_t)ss_ld(p, 4) : 0;

    fprintf(stderr, "menu-api: GetMenuItemInfoW %#" PRIx64 " item=%u bypos=%u\n", h, item, bypos);
    if (cb != MII_SIZE && cb != MII_SIZE_OLD) {   /* the size without hbmpItem is accepted, too (user32 normalizes it, as for the insertion) */
        ss_set_last_error(87u);
        R[0] = 0;
        return;
    }
    (void)read_mii(p, &io);
    if (!get_info(h, item, bypos ? MF_BYPOSITION : 0u, &io)) {
        R[0] = 0;
        return;
    }
    /* back to the guest: only what Wine's get_menu_item_info writes */
    ss_st(p + 4, 4, io.mask);
    if (io.mask & (MIIM_TYPE | MIIM_FTYPE)) ss_st(p + 8, 4, io.type);
    if (io.mask & MIIM_STATE) ss_st(p + 12, 4, io.state);
    if (io.mask & MIIM_ID) ss_st(p + 16, 4, io.id);
    ss_st(p + 24, 8, io.sub);
    if (io.mask & MIIM_CHECKMARKS) {
        ss_st(p + 32, 8, io.chk);
        ss_st(p + 40, 8, io.unchk);
    }
    if (io.mask & MIIM_DATA) ss_st(p + 48, 8, io.data);
    if (io.mask & MIIM_TYPE) ss_st(p + 56, 8, io.typedata);
    if (io.mask & (MIIM_TYPE | MIIM_STRING)) ss_st(p + 64, 4, io.cch);
    if (cb == MII_SIZE && (io.mask & (MIIM_TYPE | MIIM_BITMAP))) ss_st(p + 72, 8, io.bmp);
    R[0] = 1;
}

void ss_imp_GetMenuStringW(void)
{
    ss_mii io;

    fprintf(stderr, "menu-api: GetMenuStringW %#" PRIx64 " id=%u flags=%#x\n", R[1], (uint32_t)R[2], (uint32_t)ss_arg(5));
    memset(&io, 0, sizeof io);
    io.cbSize = MII_SIZE;
    io.mask = MIIM_STRING;
    io.typedata = R[8];
    io.cch = (uint32_t)R[9];
    if (io.cch > 0x7FFFFFFFu) io.cch = 0x7FFFFFFFu;   /* count is an int */
    R[0] = get_info(R[1], (uint32_t)R[2], (uint32_t)ss_arg(5), &io) ? io.cch : 0u;
}

void ss_imp_GetMenuItemCount(void)
{
    ss_menu *m = get_menu(R[1], 0);

    fprintf(stderr, "menu-api: GetMenuItemCount %#" PRIx64 "\n", R[1]);
    R[0] = m ? (uint64_t)m->n : 0xFFFFFFFFull;
}

void ss_imp_GetMenuItemID(void)
{
    ss_menu *m;
    uint32_t pos;

    fprintf(stderr, "menu-api: GetMenuItemID %#" PRIx64 " pos=%u\n", R[1], (uint32_t)R[2]);
    if (!find_item(R[1], (uint32_t)R[2], MF_BYPOSITION, &m, &pos)) {
        R[0] = 0xFFFFFFFFull;
        return;
    }
    R[0] = (m->items[pos].type & MF_POPUP) ? 0xFFFFFFFFull : (uint64_t)m->items[pos].id;
}

void ss_imp_GetSubMenu(void)
{
    ss_menu *m;
    uint32_t pos;

    fprintf(stderr, "menu-api: GetSubMenu %#" PRIx64 " pos=%u\n", R[1], (uint32_t)R[2]);
    if (!find_item(R[1], (uint32_t)R[2], MF_BYPOSITION, &m, &pos)) {
        R[0] = 0;
        return;
    }
    R[0] = (m->items[pos].type & MF_POPUP) ? m->items[pos].sub : 0;
}

void ss_imp_GetMenuState(void)
{
    ss_menu *m;
    uint32_t pos;
    ss_mitem *it;

    fprintf(stderr, "menu-api: GetMenuState %#" PRIx64 " pos=%u flags=%#x\n", R[1], (uint32_t)R[2], (uint32_t)R[8]);
    if (!find_item(R[1], (uint32_t)R[2], (uint32_t)R[8], &m, &pos)) {
        R[0] = 0xFFFFFFFFull;
        return;
    }
    it = &m->items[pos];
    if (it->type & MF_POPUP) {
        ss_menu *sub = get_menu(it->sub, 0);

        R[0] = sub ? (uint64_t)((sub->n << 8) | ((it->state | it->type) & 0xFFu)) : 0xFFFFFFFFull;
    } else {
        R[0] = (uint64_t)(it->type | it->state);
    }
}

void ss_imp_RemoveMenu(void)
{
    ss_menu *m;
    uint32_t pos;

    fprintf(stderr, "menu-api: RemoveMenu %#" PRIx64 " pos=%u flags=%#x\n", R[1], (uint32_t)R[2], (uint32_t)R[8]);
    if (!find_item(R[1], (uint32_t)R[2], (uint32_t)R[8], &m, &pos)) {
        R[0] = 0;
        return;
    }
    remove_at(m, pos);
    R[0] = 1;
}

uint32_t ss_crash1_menu_delete_item(uint64_t h, uint32_t id, uint32_t flags)
{
    ss_menu *m;
    uint32_t pos;

    if (!find_item(h, id, flags, &m, &pos)) return 0;
    if (m->items[pos].type & MF_POPUP) {
        ss_menu *sub = get_menu(m->items[pos].sub, 0);
        if (sub) destroy_menu(sub, 0);
    }
    remove_at(m, pos);
    return 1;
}

uint32_t ss_crash1_menu_check_item(uint64_t h, uint32_t id, uint32_t flags)
{
    ss_menu *m;
    uint32_t pos, old;

    if (!find_item(h, id, flags, &m, &pos)) return 0xFFFFFFFFu;
    old = m->items[pos].state & MF_CHECKED;
    if (flags & MF_CHECKED) m->items[pos].state |= MF_CHECKED;
    else m->items[pos].state &= ~MF_CHECKED;
    return old;
}

/* Observation only (ss_crash1_menu.h): the item texts of the live menus, in the order of the menus (creation) and then of the items. */
void ss_crash1_menu_each_text(int (*fn)(void *ctx, const uint16_t *text, size_t units), void *ctx)
{
    uint32_t k, i;

    for (k = 0; k < mn; k++) {
        ss_menu *m = mt[k];

        if (!m->live) continue;
        for (i = 0; i < m->n; i++) {
            size_t units = 0;

            if (!m->items[i].text) continue;
            while (m->items[i].text[units]) units++;
            if (fn(ctx, m->items[i].text, units)) return;
        }
    }
}

uint32_t ss_crash1_menu_enable_item(uint64_t h, uint32_t id, uint32_t flags)
{
    ss_menu *m;
    uint32_t pos, old;

    if (!find_item(h, id, flags, &m, &pos)) return 0xFFFFFFFFu;
    old = m->items[pos].state & (MF_GRAYED | MF_DISABLED);
    m->items[pos].state ^= (old ^ flags) & (MF_GRAYED | MF_DISABLED);
    return old;
}

/* TrackPopupMenu(hMenu, uFlags, x, y, nReserved, hWnd, prcRect): nothing is displayed and nobody chooses; the menu is dismissed. The page: with TPM_RETURNCMD "If the user cancels the menu without making a selection, or if an error
 * occurs, the return value is zero"; without it "the return value is nonzero if the function succeeds". No message is sent to the window (S-crash1-menu-track). */
void ss_imp_TrackPopupMenu(void)
{
    uint64_t h = R[1], hwnd = ss_arg(6);
    uint32_t flags = (uint32_t)R[2];
    ss_win_view v;
    int mok = get_menu(h, 0) != NULL, wok = ss_win_get(hwnd, &v) && v.live;

    /* written before any return below, so that the early returns have their line too (menu= and window= say which branch is taken) */
    fprintf(stderr, "menu-api: TrackPopupMenu %#" PRIx64 " flags=%#x x=%d y=%d hwnd=%#" PRIx64 " menu=%s window=%s\n", h, flags, (int32_t)(uint32_t)R[8], (int32_t)(uint32_t)R[9], hwnd,
            mok ? "yes" : "no", wok ? "yes" : "no");
    if (!get_menu(h, 1)) {
        R[0] = 0;
        return;
    }
    if (!ss_win_get(hwnd, &v) || !v.live) {
        ss_set_last_error(SS_ERROR_INVALID_WINDOW_HANDLE);
        R[0] = 0;
        return;
    }
    R[0] = (flags & 0x100u) ? 0u : 1u;
}
