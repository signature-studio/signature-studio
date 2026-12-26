/* The virtual window class table (docs/decisions/0070-virtual-window-classes.md, PROVISIONAL; the pages read and the guest's call
 * sites are in docs/investigations/getclassinfo-caller.md). A class is {name, owner hInstance, the 72 bytes of the WNDCLASSW, hIconSm,
 * atom}; nothing is ever removed (UnregisterClassW only marks the entry). Guest threads may register and look up classes: the table is
 * guarded by ss_class_lk, and guest memory is read before the lock is taken. A case the Microsoft pages leave open and every argument
 * the guest does not use stops the run through ss_stop (ss_env.h). Nothing here reads the host: no real class, no real window, no
 * module; lpfnWndProc is kept as an address and is never called. The last error is never touched. */
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_host.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_futex.h"
#include "ss_modules.h"
#include "ss_realmod.h"
#include "ss_class.h"
#include "ss_win.h"

#define CS_GLOBALCLASS 0x4000u

typedef struct {
    uint16_t name[SS_CLASS_NAME_MAX_UNITS];
    uint16_t nlen;
    uint16_t atom;
    uint64_t hinst;
    uint8_t wc[SS_CLASS_WNDCLASSW_SIZE];
    uint64_t hiconsm;           /* hIconSm of RegisterClassExW (0 for RegisterClassW); GetClassInfoExW gives it back */
    int removed;                /* decision 0123: UnregisterClassW (the entry stays so that an atom is never reused) */
} cls;

static cls *tab;
static uint64_t tab_n, tab_cap;
/* Guards tab, tab_n and tab_cap. Taken only around table access: guest memory is read and ss_stop is called outside it, except that a stop
 * may happen inside it (ss_stop aborts and calls no class function). */
static uint32_t ss_class_lk;

/* The module handles that own classes: the lifted DLL, and (decision 0104) the base of a real module (ss_realmod.h), which is that
 * module's hInstance. */
int ss_class_hinst_known(uint64_t h)
{
    return h == SS_EXE_HANDLE || (SS_REALMOD_PRESENT() && ss_realmod_find_handle(h) >= 0);
}

/* lpClassName / lpszClassName as a string: IS_INTRESOURCE values (an atom) are not read here (the callers resolve them by find_atom), and an
 * empty name is not answered. The name is at most SS_CLASS_NAME_MAX_UNITS units (Learn WNDCLASSW); every UTF-16 unit is kept, and the
 * case folding of ss_w_fold and ss_w_icmp is ASCII only. */
static uint16_t read_name(const char *api, uint64_t p, uint16_t *out)
{
    uint16_t i;

    if ((p >> 16) == 0) ss_stop(api, "the class name is an atom or NULL, not a string: not answered");
    for (i = 0; i <= SS_CLASS_NAME_MAX_UNITS; i++) {
        uint16_t c = (uint16_t)ss_ld(p + 2u * i, 2);

        if (c == 0) {
            if (i == 0) ss_stop(api, "the class name is empty: not answered");
            return i;
        }
        if (i == SS_CLASS_NAME_MAX_UNITS) ss_stop(api, "the class name is longer than 256 units (the page says RegisterClass fails, no value for it): not answered");
        out[i] = c;
    }
    return 0;
}

/* Names are compared unit for unit (ci == 0). The pages do not say whether a class name is compared without regard to case, so a
 * name that matches a registered one only without regard to case (ci == 1, ASCII folding of ss_w_icmp) is a form that stops. The caller
 * holds ss_class_lk. */
static cls *find(const uint16_t *name, uint16_t nlen, uint64_t hinst, int ci)
{
    uint64_t i;

    for (i = 0; i < tab_n; i++) {
        if (tab[i].removed || tab[i].hinst != hinst) continue;
        if (ci ? ss_w_icmp(tab[i].name, tab[i].nlen, name, nlen) == 0 : (tab[i].nlen == nlen && memcmp(tab[i].name, name, (size_t)nlen * 2u) == 0))
            return &tab[i];
    }
    return 0;
}

/* The registered class of hinst whose atom is `atom` (Learn CreateWindowExW: lpClassName may be an atom of RegisterClass or RegisterClassEx). A class
 * that UnregisterClassW removed is not found. The caller holds ss_class_lk. */
static cls *find_atom(uint16_t atom, uint64_t hinst)
{
    uint64_t i;

    for (i = 0; i < tab_n; i++) {
        if (tab[i].removed || tab[i].hinst != hinst) continue;
        if (tab[i].atom == atom) return &tab[i];
    }
    return 0;
}

/* The class with `atom` whatever its module and removal state (the accessors below answer for any class of the table). The caller holds ss_class_lk. */
static cls *find_any_atom(uint16_t atom)
{
    uint64_t i;

    for (i = 0; i < tab_n; i++)
        if (tab[i].atom == atom) return &tab[i];
    return 0;
}

/* The class name as ASCII for a stop message (decision 0123: the message names the class that was asked for). */
static void name_for_message(const uint16_t *name, uint16_t nlen, char *out, size_t cap)
{
    size_t i;

    for (i = 0; i < nlen && i + 1 < cap; i++) out[i] = name[i] < 128 ? (char)name[i] : '?';
    out[i] = 0;
}

/* Learn "About Window Classes", System Classes: the classes that the system registers (Button, ComboBox, Edit, ListBox, MDIClient, ScrollBar, Static, ComboLBox, DDEMLEvent, Message, #32768..): GetClassInfoW answers from the system, not from this table. They are not modelled: such a name stops (decision 0215 keeps this; every other unregistered name is "not found"). */
static int is_system_class_name(const uint16_t *name, uint16_t nlen)
{
    /* Learn About Window Classes, System Classes: the classes for all processes and the classes for the system only. A name of this list is a class that the system registered: GetClassInfoW answers from the system. */
    static const char *const sys[] = { "Button", "ComboBox", "Edit", "ListBox", "MDIClient", "ScrollBar", "Static", "ComboLBox", "DDEMLEvent", "Message" };
    size_t k;

    if (nlen >= 1 && name[0] == '#') return 1;     /* #32768 .. #32772: the menu, the desktop, the dialog box, the task switch window, the icon titles */
    for (k = 0; k < sizeof sys / sizeof sys[0]; k++) {
        size_t n = strlen(sys[k]), i;

        if (n != nlen) continue;
        for (i = 0; i < n; i++)
            if (ss_w_fold(name[i]) != ss_w_fold((uint16_t)(uint8_t)sys[k][i])) break;
        if (i == n) return 1;
    }
    return 0;
}

/* Decision 0215 (sweep1, replaces decisions 0123 / 0121's name lists): a class name that is not registered here and is not a system class is "not found". Learn GetClassInfoW: the return value is zero when no class
 * matches ("If the function fails, the return value is zero"); the lookup of CreateWindowEx is the same. The name's SHAPE decides nothing: the earlier code answered "not found" only for a name of the form T + an upper-case
 * letter (a Delphi class name: a reading of FL's naming, "a CHOICE WITHOUT A SOURCE (S-classname)") and for 7 names of the guest, and stopped for every other name. A predefined class (Button, Edit, ...) is a class that the
 * system registered, whose data the system gives: it is not modelled and still stops. A class of another module (RICHEDIT20W ...) is registered by that module when it is loaded; no such module is loaded here, so "not found"
 * is the answer. */
static int is_own_static_name(const uint16_t *name, uint16_t nlen)
{
    return !is_system_class_name(name, nlen);
}

/* The registration that RegisterClassW and RegisterClassExW both make. wc is the 72-byte WNDCLASSW of the call (the RegisterClassExW form is
 * converted to it by its caller), hiconsm its hIconSm. Returns the atom; the caller sets the return value. */
static uint16_t register_class(const char *api, const uint8_t *wc, uint64_t hiconsm)
{
    uint16_t name[SS_CLASS_NAME_MAX_UNITS], nlen, atom;
    uint32_t style;
    int32_t cb_cls, cb_wnd;
    uint64_t proc, hinst, nameptr;
    const char *refuse = NULL;
    cls *c;

    memcpy(&style, wc + 0, 4);
    memcpy(&proc, wc + 8, 8);
    memcpy(&cb_cls, wc + 16, 4);
    memcpy(&cb_wnd, wc + 20, 4);
    memcpy(&hinst, wc + 24, 8);
    memcpy(&nameptr, wc + 64, 8);
    if (proc == 0) ss_stop(api, "lpfnWndProc is NULL: the page gives no value for the failure, not answered");
    if (!ss_class_hinst_known(hinst)) ss_stop(api, "hInstance is not a lifted or loaded module: not answered");
    if (style & CS_GLOBALCLASS) ss_stop(api, "CS_GLOBALCLASS: application global classes (lookup from other modules) are not modelled");
    if (cb_cls < 0 || cb_cls > SS_CLASS_EXTRA_MAX || cb_wnd < 0 || cb_wnd > SS_CLASS_EXTRA_MAX)
        ss_stop(api, "cbClsExtra or cbWndExtra is outside 0..40: not answered");
    nlen = read_name(api, nameptr, name);
    ss_spin_lock(&ss_class_lk);
    if (find(name, nlen, hinst, 0)) refuse = "a class of this name is already registered by this hInstance: the page gives no value for the failure, not answered";
    else if (find(name, nlen, hinst, 1)) refuse = "a class whose name differs only in case is registered: the pages do not say if names are case-sensitive, not answered";
    else if (tab_n >= (uint64_t)(SS_CLASS_ATOM_LAST - SS_CLASS_ATOM_FIRST + 1u)) refuse = "the atoms 0xC000..0xFFFF are used up";
    else if (tab_n >= tab_cap) {
        uint64_t nc = tab_cap ? tab_cap * 2 : 16;
        cls *n = (cls *)realloc(tab, nc * sizeof *tab);

        if (!n) refuse = "out of memory";
        else {
            tab = n;
            tab_cap = nc;
        }
    }
    if (refuse) {
        ss_spin_unlock(&ss_class_lk);
        ss_stop(api, refuse);
    }
    c = &tab[tab_n];
    memset(c, 0, sizeof *c);
    memcpy(c->name, name, (size_t)nlen * 2u);
    c->nlen = nlen;
    c->hinst = hinst;
    memcpy(c->wc, wc, SS_CLASS_WNDCLASSW_SIZE);
    c->hiconsm = hiconsm;
    c->atom = (uint16_t)(SS_CLASS_ATOM_FIRST + tab_n);
    atom = c->atom;
    tab_n++;
    ss_spin_unlock(&ss_class_lk);
    return atom;
}

/* user32!RegisterClassW: ATOM f(const WNDCLASSW *lpWndClass rcx). Learn: the return value is the class atom, 0 on failure
 * (GetLastError, no value given). Answered: lpfnWndProc non-NULL, hInstance a lifted or loaded module (ss_class_hinst_known), no CS_GLOBALCLASS,
 * cbClsExtra and cbWndExtra in 0..40, a string name that is not registered by that hInstance yet. The n-th class gets the atom
 * 0xC000 + n (provisional). Everything else stops. */
void ss_imp_RegisterClassW(void)
{
    static const char api[] = "RegisterClassW";
    uint64_t p = R[1];
    uint8_t wc[SS_CLASS_WNDCLASSW_SIZE];
    unsigned i;

    if (p == 0) ss_stop(api, "lpWndClass is NULL: not answered");
    for (i = 0; i < SS_CLASS_WNDCLASSW_SIZE; i += 8) {
        uint64_t v = ss_ld(p + i, 8);

        memcpy(wc + i, &v, 8);
    }
    R[0] = register_class(api, wc, 0);
}

/* user32!RegisterClassExW: ATOM f(const WNDCLASSEXW *lpwcx rcx). Learn: the same registration as RegisterClassW, with the same answers and
 * stops. WNDCLASSEXW is WNDCLASSW with cbSize in front (style moves to offset 4) and hIconSm (the small icon) behind lpszClassName: the 72
 * bytes that the table keeps are built from it, and hIconSm is kept with them for GetClassInfoExW. No class icon is drawn or read here. cbSize
 * must be 80 (the sizeof(WNDCLASSEXW) of the page); another size stops, the page gives no value for it. */
void ss_imp_RegisterClassExW(void)
{
    static const char api[] = "RegisterClassExW";
    uint64_t p = R[1], hiconsm;
    uint8_t ex[SS_CLASS_WNDCLASSEXW_SIZE], wc[SS_CLASS_WNDCLASSW_SIZE];
    uint32_t cb;
    unsigned i;

    if (p == 0) ss_stop(api, "lpwcx is NULL: not answered");
    for (i = 0; i < SS_CLASS_WNDCLASSEXW_SIZE; i += 8) {
        uint64_t v = ss_ld(p + i, 8);

        memcpy(ex + i, &v, 8);
    }
    memcpy(&cb, ex + 0, 4);
    if (cb != SS_CLASS_WNDCLASSEXW_SIZE) ss_stop(api, "cbSize is not sizeof(WNDCLASSEXW): not answered");
    memset(wc, 0, sizeof wc);
    memcpy(wc + 0, ex + 4, 4);
    memcpy(wc + 8, ex + 8, SS_CLASS_WNDCLASSW_SIZE - 8);
    memcpy(&hiconsm, ex + 72, 8);
    R[0] = register_class(api, wc, hiconsm);
}

/* The lookup of GetClassInfoW and GetClassInfoExW. Answered: hInstance a lifted or loaded module (ss_class_hinst_known) and a name that is
 * either a string or an atom (Learn GetClassInfo: lpClassName "is either a class name string or a class atom"; an atom is resolved by
 * find_atom). A class registered by RegisterClassW or RegisterClassExW (this file) with that name and hInstance is copied into *copy and 1 is
 * returned. A name that is not registered but is one the guest registers itself at a static site: 0 (the caller answers 0, the buffer
 * untouched). Any other name stops. hInstance NULL, a NULL name or a NULL out buffer stop. */
static int class_info_lookup(const char *api, uint64_t hinst, uint64_t np, uint64_t out, cls *copy)
{
    uint16_t name[SS_CLASS_NAME_MAX_UNITS], nlen = 0;
    cls *c;
    int ci;

    if (hinst == 0) ss_stop(api, "hInstance is NULL: the system classes are not modelled");
    if (!ss_class_hinst_known(hinst)) ss_stop(api, "hInstance is not a lifted or loaded module: not answered");
    if (out == 0) ss_stop(api, "lpWndClass is NULL: not answered");
    if (np == 0) ss_stop(api, "lpClassName is NULL: not answered");
    if ((np >> 16) == 0) {
        ss_spin_lock(&ss_class_lk);
        c = find_atom((uint16_t)np, hinst);
        if (c) *copy = *c;
        ss_spin_unlock(&ss_class_lk);
        return c != NULL;
    }
    nlen = read_name(api, np, name);
    ss_spin_lock(&ss_class_lk);
    c = find(name, nlen, hinst, 0);
    if (c) *copy = *c;
    ci = c == NULL && find(name, nlen, hinst, 1) != NULL;
    ss_spin_unlock(&ss_class_lk);
    if (c) return 1;
    if (ci) ss_stop(api, "a class whose name differs only in case is registered: the pages do not say if names are case-sensitive, not answered");
    if (!is_own_static_name(name, nlen)) {
        char nm[300], why[512];

        name_for_message(name, nlen, nm, sizeof nm);
        snprintf(why, sizeof why, "the name \"%s\" is a system class (Button, Edit ...): the system registered it and gives its data; not modelled, not answered", nm);
        ss_stop(api, why);
    }
    return 0;
}

/* user32!GetClassInfoW: BOOL f(HINSTANCE hInstance rcx, LPCWSTR lpClassName rdx, LPWNDCLASSW lpWndClass r8). Learn: nonzero if a
 * matching class is found and its data copied; 0 on failure (GetLastError, no value given); hInstance NULL asks for the system
 * classes. The lookup is class_info_lookup: the 72 bytes as registered are copied, 1 is returned. */
void ss_imp_GetClassInfoW(void)
{
    uint64_t out = R[8];
    cls c;
    unsigned i;

    if (!class_info_lookup("GetClassInfoW", R[1], R[2], out, &c)) {
        R[0] = 0;
        return;
    }
    for (i = 0; i < SS_CLASS_WNDCLASSW_SIZE; i += 8) {
        uint64_t v;

        memcpy(&v, c.wc + i, 8);
        ss_st(out + i, 8, v);
    }
    R[0] = 1;
}

/* user32!GetClassInfoExW: BOOL f(HINSTANCE hInstance rcx, LPCWSTR lpszClassName rdx, LPWNDCLASSEXW lpwcx r8). Learn: as GetClassInfoW, with a
 * WNDCLASSEXW of 80 bytes. The lookup is class_info_lookup, the same table as RegisterClassExW writes: the WNDCLASSEXW is built from the 72 bytes
 * as registered, with cbSize 80 and hIconSm the one of the registration (0 for a class made by RegisterClassW). */
void ss_imp_GetClassInfoExW(void)
{
    uint64_t out = R[8];
    cls c;
    uint8_t ex[SS_CLASS_WNDCLASSEXW_SIZE];
    uint32_t cb = SS_CLASS_WNDCLASSEXW_SIZE;
    unsigned i;

    if (!class_info_lookup("GetClassInfoExW", R[1], R[2], out, &c)) {
        R[0] = 0;
        return;
    }
    memcpy(ex + 0, &cb, 4);
    memcpy(ex + 4, c.wc + 0, 4);
    memcpy(ex + 8, c.wc + 8, SS_CLASS_WNDCLASSW_SIZE - 8);
    memcpy(ex + 72, &c.hiconsm, 8);
    for (i = 0; i < SS_CLASS_WNDCLASSEXW_SIZE; i += 8) {
        uint64_t v;

        memcpy(&v, ex + i, 8);
        ss_st(out + i, 8, v);
    }
    R[0] = 1;
}

uint64_t ss_class_count(void)
{
    uint64_t n;

    ss_spin_lock(&ss_class_lk);
    n = tab_n;
    ss_spin_unlock(&ss_class_lk);
    return n;
}

/* Added by decision 0071 (virtual windows, ss_win.c). The lookup that CreateWindowExW makes; see ss_class.h. It reads the same
 * table as GetClassInfoW and has the same rules for the name and the atom; the lpfnWndProc is returned as a number and is not called here. */
int ss_class_lookup(const char *api, uint64_t np, uint64_t hinst, uint16_t *atom, uint64_t *wndproc)
{
    uint16_t name[SS_CLASS_NAME_MAX_UNITS], nlen = 0;
    cls *c;
    int ci = 0;

    if (!ss_class_hinst_known(hinst)) ss_stop(api, "the window's hInstance is not a lifted or loaded module: the class lookup is not answered");
    if (np != 0 && (np >> 16) == 0) {
        ss_spin_lock(&ss_class_lk);
        c = find_atom((uint16_t)np, hinst);
        if (c) {
            *atom = c->atom;
            memcpy(wndproc, c->wc + 8, 8);
        }
        ss_spin_unlock(&ss_class_lk);
        return c != NULL;
    }
    nlen = read_name(api, np, name);
    ss_spin_lock(&ss_class_lk);
    c = find(name, nlen, hinst, 0);
    if (c) {
        *atom = c->atom;
        memcpy(wndproc, c->wc + 8, 8);
    } else {
        ci = find(name, nlen, hinst, 1) != NULL;
    }
    ss_spin_unlock(&ss_class_lk);
    if (c) return 1;
    if (ci) ss_stop(api, "the class name differs from a registered one only in case: the pages do not say if names are case-sensitive");
    if (!is_own_static_name(name, nlen)) ss_stop(api, "the class is a system class (Button, Edit ...): the system registered it and gives its data; not modelled, not answered");
    return 0;
}

/* Added by decision 0119 (wall 15, PROVISIONAL; ss_win.c SetClassLongPtrW): replaces one value of the WNDCLASSW kept for the class `atom`. Learn (SetClassLongPtrW):
 * GCLP_HICON (-14) "Replaces a handle to the icon associated with the class"; "the return value is the previous value of the specified offset"; WNDCLASSW.hIcon is at
 * offset 32 (ss_class.h). No other index is answered (GCLP_HCURSOR, GCLP_HBRBACKGROUND, GCLP_WNDPROC, the extra class memory, ... stop by name: the guest asks only
 * GCLP_HICON, and each of the others has a side that the table does not model). GetClassInfoW then reports the new hIcon (it copies the same 72 bytes). */
void ss_class_set_hicon(const char *api, uint16_t atom, uint64_t value, uint64_t *prev)
{
    cls *c;

    ss_spin_lock(&ss_class_lk);
    c = find_any_atom(atom);
    if (c) {
        memcpy(prev, c->wc + SS_CLASS_WC_OFF_HICON, 8);
        memcpy(c->wc + SS_CLASS_WC_OFF_HICON, &value, 8);
    }
    ss_spin_unlock(&ss_class_lk);
    if (!c) ss_stop(api, "the class of the window is not in the class table");
}

/* Issue #2069 (SetClassLongPtrW with GCL_STYLE -26, decision 0119): the `style` member of the WNDCLASSW (offset 0, UINT, 4 bytes) is
 * replaced by `value`, and *prev gets the previous style. Learn SetClassLongPtrW: "the return value is the previous value of the specified
 * offset". ss_class_style_of reads the new value from now on (decision 0125: the DC flags CS_OWNDC, CS_CLASSDC, CS_PARENTDC). */
void ss_class_set_style(const char *api, uint16_t atom, uint32_t value, uint32_t *prev)
{
    cls *c;

    ss_spin_lock(&ss_class_lk);
    c = find_any_atom(atom);
    if (c) {
        memcpy(prev, c->wc + 0, 4);
        memcpy(c->wc + 0, &value, 4);
    }
    ss_spin_unlock(&ss_class_lk);
    if (!c) ss_stop(api, "the class of the window is not in the class table");
}

/* Issue #1791: the members that GetClassLongPtrW reads from the WNDCLASSW kept by RegisterClassW (Learn GetClassLongPtr: the nIndex values;
 * the offsets are the layout of ss_class.h). cbClsExtra and cbWndExtra are int (Learn WNDCLASSW); the style is a UINT. */
static const struct { int32_t index; uint32_t off; uint32_t size; int is_int; } getlong_member[] = {
    { SS_GCLP_MENUNAME, 56, 8, 0 },
    { SS_GCLP_HBRBACKGROUND, 48, 8, 0 },
    { SS_GCLP_HCURSOR, 40, 8, 0 },
    { SS_GCLP_HICON, 32, 8, 0 },
    { SS_GCLP_HMODULE, 24, 8, 0 },
    { SS_GCL_CBWNDEXTRA, 20, 4, 1 },
    { SS_GCL_CBCLSEXTRA, 16, 4, 1 },
    { SS_GCLP_WNDPROC, 8, 8, 0 },
    { SS_GCL_STYLE, 0, 4, 0 },
};

/* 1 and *out when nIndex is one of the nine and the class `atom` is in the table; 0 when nIndex is not one of them (nothing is read). */
int ss_class_getlong_of(const char *api, uint16_t atom, int32_t index, uint64_t *out)
{
    size_t k, n = sizeof getlong_member / sizeof getlong_member[0];
    cls *c;

    for (k = 0; k < n; k++)
        if (getlong_member[k].index == index) break;
    if (k == n) return 0;
    ss_spin_lock(&ss_class_lk);
    c = find_any_atom(atom);
    if (c) {
        const uint8_t *p = c->wc + getlong_member[k].off;

        if (getlong_member[k].size == 8) {
            uint64_t v;

            memcpy(&v, p, 8);
            *out = v;
        } else if (getlong_member[k].is_int) {
            int32_t v;

            memcpy(&v, p, 4);
            *out = (uint64_t)(int64_t)v;
        } else {
            uint32_t v;

            memcpy(&v, p, 4);
            *out = v;
        }
    }
    ss_spin_unlock(&ss_class_lk);
    if (!c) ss_stop(api, "the class of the window is not in the class table");
    return 1;
}

/* Decision 0123: see ss_class.h. */
int ss_class_name_of(uint16_t atom, uint16_t *out, uint16_t *len)
{
    cls *c;
    int found;

    ss_spin_lock(&ss_class_lk);
    c = find_any_atom(atom);
    found = c != NULL;
    if (found) {
        memcpy(out, c->name, (size_t)c->nlen * 2u);
        *len = c->nlen;
    }
    ss_spin_unlock(&ss_class_lk);
    return found;
}

/* Decision 0125: see ss_class.h. */
int ss_class_style_of(uint16_t atom, uint32_t *style)
{
    cls *c;
    int found;

    ss_spin_lock(&ss_class_lk);
    c = find_any_atom(atom);
    found = c != NULL;
    if (found) memcpy(style, c->wc + 0, 4);
    ss_spin_unlock(&ss_class_lk);
    return found;
}

int ss_class_hbrbackground_of(uint16_t atom, uint64_t *hbr)
{
    cls *c;
    int found;

    ss_spin_lock(&ss_class_lk);
    c = find_any_atom(atom);
    found = c != NULL;
    if (found) memcpy(hbr, c->wc + SS_CLASS_WC_OFF_HBRBACKGROUND, 8);
    ss_spin_unlock(&ss_class_lk);
    return found;
}

/* Decision 0136: the hCursor of the WNDCLASSW that registered `atom` (offset 40 of the layout above), 0 when the atom is not in the table or the class has none. No state moves. */
uint64_t ss_class_hcursor_of(uint16_t atom)
{
    cls *c;
    uint64_t h = 0;

    ss_spin_lock(&ss_class_lk);
    c = find_any_atom(atom);
    if (c) memcpy(&h, c->wc + 40, 8);
    ss_spin_unlock(&ss_class_lk);
    return h;
}

void ss_imp_UnregisterClassW(void)
{
    static const char api[] = "UnregisterClassW";
    uint64_t np = R[1], hinst = R[2];
    uint16_t name[SS_CLASS_NAME_MAX_UNITS], nlen = 0;
    uint64_t i, idx = 0;
    int found = 0;

    if (hinst != 0 && !ss_class_hinst_known(hinst)) ss_stop(api, "hInstance is not a lifted or loaded module nor NULL: not answered");
    if ((np >> 16) != 0) nlen = read_name(api, np, name);
    /* ss_win_count_of_atom reads the window table of ss_win.c under ss_win_tab_lock (the lock order is ss_class_lk, then that lock) and never calls back here.
     * CreateWindowExW builds its record at tab_n and publishes it (tab_n++) under ss_win_tab_lock once the record is whole, so this count never sees a
     * partial record. Limit: CreateWindowExW takes its class lookup under ss_class_lk and publishes the window later, under the table lock alone; a class
     * that another thread unregisters between those two steps is removed while that window is being created, and the count does not see the window. */
    ss_spin_lock(&ss_class_lk);
    if ((np >> 16) == 0) {
        /* an atom: "it must be a class atom created by a previous call to RegisterClass or RegisterClassEx" */
        for (i = 0; i < tab_n; i++)
            if (!tab[i].removed && tab[i].atom == (uint16_t)np && (hinst == 0 || tab[i].hinst == hinst)) { idx = i; found = 1; }
    } else if (hinst != 0) {
        cls *c = find(name, nlen, hinst, 0);

        if (c) {
            idx = (uint64_t)(c - tab);
            found = 1;
        }
    } else {
        for (i = 0; i < tab_n; i++)
            if (!tab[i].removed && tab[i].nlen == nlen && memcmp(tab[i].name, name, (size_t)nlen * 2u) == 0) { idx = i; found = 1; }
    }
    if (found && ss_win_count_of_atom && ss_win_count_of_atom(tab[idx].atom) != 0) {
        ss_spin_unlock(&ss_class_lk);
        ss_set_last_error(SS_ERROR_CLASS_HAS_WINDOWS);
        R[0] = 0;
        return;
    }
    if (found) tab[idx].removed = 1;
    ss_spin_unlock(&ss_class_lk);
    if (!found) {
        ss_set_last_error(SS_ERROR_CLASS_DOES_NOT_EXIST);
        R[0] = 0;
        return;
    }
    R[0] = 1;
}
