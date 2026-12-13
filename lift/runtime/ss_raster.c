/* The pixel model (decision 0126, PROVISIONAL; docs/decisions/0126-pixel-model-and-walls.md; ss_raster.h). Pure C: it holds pixels and the drawing surfaces of top-level windows, nothing else.
 * Where a number or a rule comes from Microsoft Learn the comment names the page; every other value is a CHOICE WITHOUT A SOURCE named S-... in the decision document. */
#define _GNU_SOURCE
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_raster.h"
#include "ss_desk.h"
void ss_desk_wrote(uint32_t lid, int64_t x0, int64_t y0, int64_t x1, int64_t y1) __attribute__((weak));   /* ss_desk.c; a link list without it (the native tests) leaves it null */
void ss_win_surface_made(uint32_t lid) __attribute__((weak));   /* ss_win.c (Issue #1483): a surface of new pixels was made for lid */
void ss_win_area_wrote(uint32_t lid, ss_rrect r) __attribute__((weak));   /* ss_win.c (Issue #1483): the written rectangle of lid gets the controllers' colour where it is zero */
void ss_thread_dwm_catchup(void) __attribute__((weak));   /* ss_thread.c: catch up DwmFlush missed vblanks after heavy blits */


uint64_t trace_call_count(void) __attribute__((weak));
void ss_win_table_report(FILE *f) __attribute__((weak));

/* Checked-in table of the 256 ternary raster-operation codes: the high word is the operation index and the low word the code. Source: Microsoft Learn 'Ternary Raster Operations' (table 'Raster-Operation Codes', fetched 2026-10-31).
 * No generator is in this tree (tools/gen_rop3.py is not there; L-008), so the table is maintained by hand against that page. */
static const uint32_t rop3_code[256] = {
    0x00000042u, 0x00010289u, 0x00020C89u, 0x000300AAu, 0x00040C88u, 0x000500A9u,
    0x00060865u, 0x000702C5u, 0x00080F08u, 0x00090245u, 0x000A0329u, 0x000B0B2Au,
    0x000C0324u, 0x000D0B25u, 0x000E08A5u, 0x000F0001u, 0x00100C85u, 0x001100A6u,
    0x00120868u, 0x001302C8u, 0x00140869u, 0x001502C9u, 0x00165CCAu, 0x00171D54u,
    0x00180D59u, 0x00191CC8u, 0x001A06C5u, 0x001B0768u, 0x001C06CAu, 0x001D0766u,
    0x001E01A5u, 0x001F0385u, 0x00200F09u, 0x00210248u, 0x00220326u, 0x00230B24u,
    0x00240D55u, 0x00251CC5u, 0x002606C8u, 0x00271868u, 0x00280369u, 0x002916CAu,
    0x002A0CC9u, 0x002B1D58u, 0x002C0784u, 0x002D060Au, 0x002E064Au, 0x002F0E2Au,
    0x0030032Au, 0x00310B28u, 0x00320688u, 0x00330008u, 0x003406C4u, 0x00351864u,
    0x003601A8u, 0x00370388u, 0x0038078Au, 0x00390604u, 0x003A0644u, 0x003B0E24u,
    0x003C004Au, 0x003D18A4u, 0x003E1B24u, 0x003F00EAu, 0x00400F0Au, 0x00410249u,
    0x00420D5Du, 0x00431CC4u, 0x00440328u, 0x00450B29u, 0x004606C6u, 0x0047076Au,
    0x00480368u, 0x004916C5u, 0x004A0789u, 0x004B0605u, 0x004C0CC8u, 0x004D1954u,
    0x004E0645u, 0x004F0E25u, 0x00500325u, 0x00510B26u, 0x005206C9u, 0x00530764u,
    0x005408A9u, 0x00550009u, 0x005601A9u, 0x00570389u, 0x00580785u, 0x00590609u,
    0x005A0049u, 0x005B18A9u, 0x005C0649u, 0x005D0E29u, 0x005E1B29u, 0x005F00E9u,
    0x00600365u, 0x006116C6u, 0x00620786u, 0x00630608u, 0x00640788u, 0x00650606u,
    0x00660046u, 0x006718A8u, 0x006858A6u, 0x00690145u, 0x006A01E9u, 0x006B178Au,
    0x006C01E8u, 0x006D1785u, 0x006E1E28u, 0x006F0C65u, 0x00700CC5u, 0x00711D5Cu,
    0x00720648u, 0x00730E28u, 0x00740646u, 0x00750E26u, 0x00761B28u, 0x007700E6u,
    0x007801E5u, 0x00791786u, 0x007A1E29u, 0x007B0C68u, 0x007C1E24u, 0x007D0C69u,
    0x007E0955u, 0x007F03C9u, 0x008003E9u, 0x00810975u, 0x00820C49u, 0x00831E04u,
    0x00840C48u, 0x00851E05u, 0x008617A6u, 0x008701C5u, 0x008800C6u, 0x00891B08u,
    0x008A0E06u, 0x008B0666u, 0x008C0E08u, 0x008D0668u, 0x008E1D7Cu, 0x008F0CE5u,
    0x00900C45u, 0x00911E08u, 0x009217A9u, 0x009301C4u, 0x009417AAu, 0x009501C9u,
    0x00960169u, 0x0097588Au, 0x00981888u, 0x00990066u, 0x009A0709u, 0x009B07A8u,
    0x009C0704u, 0x009D07A6u, 0x009E16E6u, 0x009F0345u, 0x00A000C9u, 0x00A11B05u,
    0x00A20E09u, 0x00A30669u, 0x00A41885u, 0x00A50065u, 0x00A60706u, 0x00A707A5u,
    0x00A803A9u, 0x00A90189u, 0x00AA0029u, 0x00AB0889u, 0x00AC0744u, 0x00AD06E9u,
    0x00AE0B06u, 0x00AF0229u, 0x00B00E05u, 0x00B10665u, 0x00B21974u, 0x00B30CE8u,
    0x00B4070Au, 0x00B507A9u, 0x00B616E9u, 0x00B70348u, 0x00B8074Au, 0x00B906E6u,
    0x00BA0B09u, 0x00BB0226u, 0x00BC1CE4u, 0x00BD0D7Du, 0x00BE0269u, 0x00BF08C9u,
    0x00C000CAu, 0x00C11B04u, 0x00C21884u, 0x00C3006Au, 0x00C40E04u, 0x00C50664u,
    0x00C60708u, 0x00C707AAu, 0x00C803A8u, 0x00C90184u, 0x00CA0749u, 0x00CB06E4u,
    0x00CC0020u, 0x00CD0888u, 0x00CE0B08u, 0x00CF0224u, 0x00D00E0Au, 0x00D1066Au,
    0x00D20705u, 0x00D307A4u, 0x00D41D78u, 0x00D50CE9u, 0x00D616EAu, 0x00D70349u,
    0x00D80745u, 0x00D906E8u, 0x00DA1CE9u, 0x00DB0D75u, 0x00DC0B04u, 0x00DD0228u,
    0x00DE0268u, 0x00DF08C8u, 0x00E003A5u, 0x00E10185u, 0x00E20746u, 0x00E306EAu,
    0x00E40748u, 0x00E506E5u, 0x00E61CE8u, 0x00E70D79u, 0x00E81D74u, 0x00E95CE6u,
    0x00EA02E9u, 0x00EB0849u, 0x00EC02E8u, 0x00ED0848u, 0x00EE0086u, 0x00EF0A08u,
    0x00F00021u, 0x00F10885u, 0x00F20B05u, 0x00F3022Au, 0x00F40B0Au, 0x00F50225u,
    0x00F60265u, 0x00F708C5u, 0x00F802E5u, 0x00F90845u, 0x00FA0089u, 0x00FB0A09u,
    0x00FC008Au, 0x00FD0A0Au, 0x00FE02A9u, 0x00FF0062u,
};


/* ---- raster operations (Learn "Ternary Raster Operations" and "Binary Raster Operations") ---- */

int ss_r_rop3_valid(uint32_t code, uint32_t *idx)
{
    uint32_t i = code >> 16;

    if (code & 0xFF000000u) return 0;
    if (i > 0xFFu || rop3_code[i] != code) return 0;
    if (idx) *idx = i;
    return 1;
}

uint32_t ss_r_rop3_code(uint32_t idx) { return rop3_code[idx & 0xFFu]; }

/* The index is a truth table over (P, S, D): bit (P << 2 | S << 1 | D) of... the page defines the index as the result on the predefined values P = 0xF0, S = 0xCC, D = 0xAA, so bit k of the index is
 * the result for the operand bits that the bit k of those three values holds (P = bit k of 0xF0, S = bit k of 0xCC, D = bit k of 0xAA). */
static int rop3_bit(uint32_t idx, uint32_t p, uint32_t s, uint32_t d)
{
    uint32_t k = (p ? 4u : 0u) | (s ? 2u : 0u) | (d ? 1u : 0u);

    return (int)((idx >> k) & 1u);
}

int ss_r_idx_uses_source(uint32_t idx)
{
    for (uint32_t k = 0; k < 8; k++)
        if (rop3_bit(idx, (k >> 2) & 1u, (k >> 1) & 1u, k & 1u) != rop3_bit(idx, (k >> 2) & 1u, !((k >> 1) & 1u), k & 1u)) return 1;
    return 0;
}

int ss_r_idx_uses_pattern(uint32_t idx)
{
    for (uint32_t k = 0; k < 8; k++)
        if (rop3_bit(idx, (k >> 2) & 1u, (k >> 1) & 1u, k & 1u) != rop3_bit(idx, !((k >> 2) & 1u), (k >> 1) & 1u, k & 1u)) return 1;
    return 0;
}

int ss_r_idx_uses_dest(uint32_t idx)
{
    for (uint32_t k = 0; k < 8; k++)
        if (rop3_bit(idx, (k >> 2) & 1u, (k >> 1) & 1u, k & 1u) != rop3_bit(idx, (k >> 2) & 1u, (k >> 1) & 1u, !(k & 1u))) return 1;
    return 0;
}

uint32_t ss_r_rop3(uint32_t idx, uint32_t p, uint32_t s, uint32_t d)
{
    uint32_t r = 0;

    for (uint32_t k = 0; k < 8; k++) {
        if (!((idx >> k) & 1u)) continue;
        r |= ((k & 4u) ? p : ~p) & ((k & 2u) ? s : ~s) & ((k & 1u) ? d : ~d);
    }
    return r & 0xFFFFFFu;
}

/* The mix modes. SDK numbers (UNOFFICIAL): 1 R2_BLACK, 2 NOTMERGEPEN, 3 MASKNOTPEN, 4 NOTCOPYPEN, 5 MASKPENNOT, 6 NOT, 7 XORPEN, 8 NOTMASKPEN, 9 MASKPEN, 10 NOTXORPEN, 11 NOP, 12 MERGENOTPEN, 13 COPYPEN,
 * 14 MERGEPENNOT, 15 MERGEPEN, 16 WHITE. The Boolean operation of each is the one the page lists (Binary Raster Operations: R2_MASKNOTPEN DPna, R2_MASKPEN DPa, R2_MASKPENNOT PDna, R2_MERGENOTPEN DPno,
 * R2_MERGEPEN DPo, R2_MERGEPENNOT PDno, R2_NOT Dn, R2_NOTCOPYPEN Pn, R2_NOTMASKPEN DPan, R2_NOTMERGEPEN DPon, R2_NOTXORPEN DPxn, R2_XORPEN DPx; R2_BLACK 0, R2_WHITE 1, R2_COPYPEN P, R2_NOP D). */
int ss_r_rop2_valid(uint32_t mode) { return mode >= 1u && mode <= 16u; }

uint32_t ss_r_rop2(uint32_t mode, uint32_t p, uint32_t d)
{
    uint32_t r;

    switch (mode) {
    case 1: r = 0; break;
    case 2: r = ~(d | p); break;
    case 3: r = d & ~p; break;
    case 4: r = ~p; break;
    case 5: r = p & ~d; break;
    case 6: r = ~d; break;
    case 7: r = d ^ p; break;
    case 8: r = ~(d & p); break;
    case 9: r = d & p; break;
    case 10: r = ~(d ^ p); break;
    case 11: r = d; break;
    case 12: r = d | ~p; break;
    case 13: r = p; break;
    case 14: r = p | ~d; break;
    case 15: r = d | p; break;
    default: r = 0xFFFFFFu; break;
    }
    return r & 0xFFFFFFu;
}

/* ---- surfaces ---- */

uint8_t *ss_r_row(const ss_rsurf *s, uint32_t y)
{
    uint64_t r = s->bottom_up ? (uint64_t)s->height - 1u - y : y;

    return s->bits + r * s->stride;
}

int ss_r_direct(const ss_rsurf *s)
{
    if (!s->bits) return 0;
    if (s->bpp == 24) return s->comp == 0;
    if (s->bpp == 32) return s->comp == 0 || (s->comp == 3 && s->masks[0] == 0x00FF0000u && s->masks[1] == 0x0000FF00u && s->masks[2] == 0x000000FFu);
    return 0;
}

int ss_r_writable(const ss_rsurf *s)
{
    return ss_r_direct(s) || (s->bits && s->bpp == 1 && s->comp == 0);
}

int ss_r_readable(const ss_rsurf *s)
{
    if (ss_r_direct(s)) return 1;
    return s->bits && (s->bpp == 8 || s->bpp == 4 || s->bpp == 1) && s->comp == 0 && s->ncolors > 0 && s->clr;
}

int ss_r_same_format(const ss_rsurf *a, const ss_rsurf *b)
{
    if (a->bpp != b->bpp || a->comp != b->comp) return 0;
    for (uint32_t i = 0; i < 3; i++)
        if (a->masks[i] != b->masks[i]) return 0;
    if (a->bpp <= 8) {
        if (a->ncolors != b->ncolors) return 0;
        for (uint32_t i = 0; i < a->ncolors; i++)
            if (a->clr[i] != b->clr[i]) return 0;
    }
    return 1;
}

uint32_t ss_r_get(const ss_rsurf *s, uint32_t x, uint32_t y)
{
    const uint8_t *p = ss_r_row(s, y);

    if (s->bpp <= 8) {
        uint32_t i, c;

        if (s->bpp == 8) i = p[x];
        else if (s->bpp == 4) i = (p[x >> 1] >> ((x & 1u) ? 0 : 4)) & 0xFu;
        else i = (p[x >> 3] >> (7u - (x & 7u))) & 1u;
        c = i < s->ncolors ? s->clr[i] : 0u;
        return ((c & 0xFFu) << 16) | (c & 0xFF00u) | ((c >> 16) & 0xFFu);
    }
    p += (uint64_t)x * (s->bpp / 8u);
    return (uint32_t)p[2] | ((uint32_t)p[1] << 8) | ((uint32_t)p[0] << 16);
}

void ss_r_put(const ss_rsurf *s, uint32_t x, uint32_t y, uint32_t cref)
{
    uint32_t n = s->bpp / 8u;
    uint8_t *p;

    if (s->bpp == 1) {
        uint8_t *q = ss_r_row(s, y) + (x >> 3), m = (uint8_t)(0x80u >> (x & 7u));

        if (cref & 0xFFFFFFu) *q |= m;
        else *q &= (uint8_t)~m;
        return;
    }
    p = ss_r_row(s, y) + (uint64_t)x * n;

    p[0] = (uint8_t)(cref >> 16);
    p[1] = (uint8_t)(cref >> 8);
    p[2] = (uint8_t)cref;
    if (n == 4) p[3] = 0;
}

ss_rrect ss_r_bounds(const ss_rsurf *s)
{
    ss_rrect r = { 0, 0, (int64_t)s->width, (int64_t)s->height };

    return r;
}

void ss_r_clip(ss_rrect *r, const ss_rrect *c)
{
    if (r->x0 < c->x0) r->x0 = c->x0;
    if (r->y0 < c->y0) r->y0 = c->y0;
    if (r->x1 > c->x1) r->x1 = c->x1;
    if (r->y1 > c->y1) r->y1 = c->y1;
    if (r->x1 < r->x0) r->x1 = r->x0;
    if (r->y1 < r->y0) r->y1 = r->y0;
}

int ss_r_empty(const ss_rrect *r) { return r->x1 <= r->x0 || r->y1 <= r->y0; }

static ss_rrect eff_clip(const ss_rsurf *d, const ss_rrect *clip)
{
    ss_rrect c = ss_r_bounds(d);

    if (clip) ss_r_clip(&c, clip);
    return c;
}

/* ---- the operations ---- */

static uint32_t cref_to_bgr0(uint32_t cref)
{
    return ((cref >> 16) & 0xFFu) | (cref & 0xFF00u) | ((cref & 0xFFu) << 16);
}

uint64_t ss_r_rop_rect(const ss_rsurf *d, const ss_rrect *clip, ss_rrect r, uint32_t idx, uint32_t pat)
{
    ss_rrect c = eff_clip(d, clip);
    int ud = ss_r_idx_uses_dest(idx);
    uint64_t n = 0;

    ss_r_clip(&r, &c);
    if (ss_r_empty(&r)) return 0;
    if (d->bpp == 32 && ss_r_direct(d)) {
        uint32_t w = (uint32_t)(r.x1 - r.x0);

        if (!ud) {
            uint32_t px = cref_to_bgr0(ss_r_rop3(idx, pat, 0u, 0u));

            for (int64_t y = r.y0; y < r.y1; y++) {
                uint32_t *row = (uint32_t *)(void *)(ss_r_row(d, (uint32_t)y) + (uint64_t)r.x0 * 4u);

                if (px == 0u) memset(row, 0, (size_t)w * 4u);
                else for (uint32_t x = 0; x < w; x++) row[x] = px;
            }
            return (uint64_t)w * (uint64_t)(r.y1 - r.y0);
        }
        if (idx == SS_R_DSTINVERT_IDX) {
            for (int64_t y = r.y0; y < r.y1; y++) {
                uint32_t *row = (uint32_t *)(void *)(ss_r_row(d, (uint32_t)y) + (uint64_t)r.x0 * 4u);

                for (uint32_t x = 0; x < w; x++) row[x] = (~row[x]) & 0x00FFFFFFu;
            }
            return (uint64_t)w * (uint64_t)(r.y1 - r.y0);
        }
        if (idx == 0x5Au) {   /* PATINVERT: D ^ P */
            uint32_t px = cref_to_bgr0(pat & 0xFFFFFFu);

            for (int64_t y = r.y0; y < r.y1; y++) {
                uint32_t *row = (uint32_t *)(void *)(ss_r_row(d, (uint32_t)y) + (uint64_t)r.x0 * 4u);

                for (uint32_t x = 0; x < w; x++) row[x] = (row[x] ^ px) & 0x00FFFFFFu;
            }
            return (uint64_t)w * (uint64_t)(r.y1 - r.y0);
        }
    } else if (!ud && d->bpp == 24 && ss_r_direct(d)) {
        uint32_t val = ss_r_rop3(idx, pat, 0u, 0u);
        uint8_t b0 = (uint8_t)(val >> 16), b1 = (uint8_t)(val >> 8), b2 = (uint8_t)val;
        uint32_t w = (uint32_t)(r.x1 - r.x0);

        for (int64_t y = r.y0; y < r.y1; y++) {
            uint8_t *p = ss_r_row(d, (uint32_t)y) + (uint64_t)r.x0 * 3u;

            if ((b0 | b1 | b2) == 0u) memset(p, 0, (size_t)w * 3u);
            else for (uint32_t x = 0; x < w; x++, p += 3) { p[0] = b0; p[1] = b1; p[2] = b2; }
        }
        return (uint64_t)w * (uint64_t)(r.y1 - r.y0);
    }
    for (int64_t y = r.y0; y < r.y1; y++)
        for (int64_t x = r.x0; x < r.x1; x++) {
            uint32_t dc = ud ? ss_r_get(d, (uint32_t)x, (uint32_t)y) : 0u;

            ss_r_put(d, (uint32_t)x, (uint32_t)y, ss_r_rop3(idx, pat, 0u, dc));
            n++;
        }
    return n;
}

uint64_t ss_r_mix_rect(const ss_rsurf *d, const ss_rrect *clip, ss_rrect r, uint32_t rop2, uint32_t pen)
{
    ss_rrect c = eff_clip(d, clip);
    uint64_t n = 0;

    ss_r_clip(&r, &c);
    if (ss_r_empty(&r) || rop2 == 11u) return 0;
    if (d->bpp == 32 && ss_r_direct(d) && (rop2 == 1u || rop2 == 6u || rop2 == 7u || rop2 == 13u || rop2 == 16u)) {
        uint32_t w = (uint32_t)(r.x1 - r.x0);
        uint32_t px = rop2 == 1u ? 0u : (rop2 == 16u ? 0x00FFFFFFu : cref_to_bgr0(pen & 0xFFFFFFu));

        for (int64_t y = r.y0; y < r.y1; y++) {
            uint32_t *row = (uint32_t *)(void *)(ss_r_row(d, (uint32_t)y) + (uint64_t)r.x0 * 4u);

            if (rop2 == 1u) memset(row, 0, (size_t)w * 4u);
            else if (rop2 == 13u || rop2 == 16u) for (uint32_t x = 0; x < w; x++) row[x] = px;
            else if (rop2 == 6u) for (uint32_t x = 0; x < w; x++) row[x] = (~row[x]) & 0x00FFFFFFu;
            else for (uint32_t x = 0; x < w; x++) row[x] = (row[x] ^ px) & 0x00FFFFFFu;
        }
        return (uint64_t)w * (uint64_t)(r.y1 - r.y0);
    }
    for (int64_t y = r.y0; y < r.y1; y++)
        for (int64_t x = r.x0; x < r.x1; x++) {
            ss_r_put(d, (uint32_t)x, (uint32_t)y, ss_r_rop2(rop2, pen, ss_r_get(d, (uint32_t)x, (uint32_t)y)));
            n++;
        }
    return n;
}

/* The colour of the source pixel (x, y) as the destination `d` takes it: the conversions of the monochrome and colour surfaces (the fields of ss_rsurf). */
static uint32_t src_color(const ss_rsurf *d, const ss_rsurf *s, int64_t x, int64_t y)
{
    uint32_t c = ss_r_get(s, (uint32_t)x, (uint32_t)y);

    if (s->bpp == 1 && d->bpp != 1 && s->conv_set) return c ? s->conv_bg : s->conv_fg;
    if (d->bpp == 1 && s->bpp != 1 && d->mono_key_set) return c == d->mono_key ? 0xFFFFFFu : 0u;
    return c;
}

/* Decision 0245 (alpha2) and its addendum (alpha2b): did a run of ss_r_blit calls change the destination? The caller (ss_gdi.c, for a window surface) calls ss_r_changed_begin(), makes its ss_r_blit calls, and asks
 * ss_r_changed(&r): 0 when every call compared its bytes with the destination while it wrote and none differed (the surface is exactly as it was: nothing is to be told to the compositor), else 1 with r narrowed to
 * [the first row that differed, the end of the call that found it) and to the rows of the calls after it (when a call could not compare, r stays as it was). Only the plain copies compare (SRCCOPY between two 32-bit
 * surfaces, the two paths below), in the same pass that writes: a load of the destination word and an OR of the difference. Addendum alpha2b: once a row has differed the answer is "changed" whatever follows, so the
 * rest of that call, and every later call of the run, is copied as before (no load of the destination, no OR): the cost of a copy that changes the picture is the cost without the comparison, except for the rows up to
 * the first one that differs. Any other call of the run (another raster operation, another format, a copy inside one surface) sets "unknown". With no begin the calls compare nothing and cost what they cost before. */
static int ch_active, ch_unknown, ch_any;
static int64_t ch_y0, ch_y1;
static int df_active, df_unknown;
static ss_rrect df_rects[SS_R_DIFF_MAX];
static unsigned df_n;

void ss_r_changed_begin(void)
{
    ch_active = 1;
    ch_unknown = 0;
    ch_any = 0;
}

int ss_r_changed(ss_rrect *r)
{
    int unknown = ch_unknown, any = ch_any;
    int64_t y0 = ch_y0, y1 = ch_y1;

    ch_active = 0;
    if (unknown) return 1;
    if (!any) return 0;
    if (y0 > r->y0) r->y0 = y0;
    if (y1 < r->y1) r->y1 = y1;
    return 1;
}

void ss_r_diff_begin(void)
{
    df_active = 1;
    df_unknown = 0;
    df_n = 0;
}

int ss_r_diff_end(ss_rrect *out, unsigned cap)
{
    int unknown = df_unknown;
    unsigned n = df_n;

    df_active = 0;
    df_unknown = 0;
    df_n = 0;
    if (unknown) return -1;
    if (n > cap) {
        ss_rrect u = df_rects[0];
        for (unsigned i = 1; i < n; i++) {
            if (df_rects[i].x0 < u.x0) u.x0 = df_rects[i].x0;
            if (df_rects[i].y0 < u.y0) u.y0 = df_rects[i].y0;
            if (df_rects[i].x1 > u.x1) u.x1 = df_rects[i].x1;
            if (df_rects[i].y1 > u.y1) u.y1 = df_rects[i].y1;
        }
        if (cap > 0) {
            out[0] = u;
            return 1;
        }
        return -1;
    }
    for (unsigned i = 0; i < n; i++) out[i] = df_rects[i];
    return (int)n;
}

static void df_add_span(int64_t x0, int64_t y0, int64_t x1, int64_t y1)
{
    uint64_t an = (uint64_t)(x1 - x0) * (uint64_t)(y1 - y0);

    for (unsigned i = 0; i < df_n; i++) {
        ss_rrect *r = &df_rects[i];
        int64_t ux0 = x0 < r->x0 ? x0 : r->x0;
        int64_t uy0 = y0 < r->y0 ? y0 : r->y0;
        int64_t ux1 = x1 > r->x1 ? x1 : r->x1;
        int64_t uy1 = y1 > r->y1 ? y1 : r->y1;

        if (x0 >= r->x0 && y0 >= r->y0 && x1 <= r->x1 && y1 <= r->y1) return;
        if (y1 >= r->y0 - 4 && y0 <= r->y1 + 4 && x0 <= r->x1 + 32 && r->x0 <= x1 + 32) {
            uint64_t ar = (uint64_t)(r->x1 - r->x0) * (uint64_t)(r->y1 - r->y0);
            uint64_t au = (uint64_t)(ux1 - ux0) * (uint64_t)(uy1 - uy0);

            if (ar + an <= (UINT64_MAX / 5u) && au * 4u <= (ar + an) * 5u) {
                r->x0 = ux0; r->y0 = uy0; r->x1 = ux1; r->y1 = uy1;
                return;
            }
        }
    }
    if (df_n < SS_R_DIFF_MAX) {
        df_rects[df_n++] = (ss_rrect){ x0, y0, x1, y1 };
        return;
    }
    {
        unsigned bi = 0;
        uint64_t best = UINT64_MAX;

        for (unsigned i = 0; i < df_n; i++) {
            ss_rrect *r = &df_rects[i];
            int64_t ux0 = x0 < r->x0 ? x0 : r->x0;
            int64_t uy0 = y0 < r->y0 ? y0 : r->y0;
            int64_t ux1 = x1 > r->x1 ? x1 : r->x1;
            int64_t uy1 = y1 > r->y1 ? y1 : r->y1;
            uint64_t grow = (uint64_t)(ux1 - ux0) * (uint64_t)(uy1 - uy0) - (uint64_t)(r->x1 - r->x0) * (uint64_t)(r->y1 - r->y0);

            if (grow < best) {
                best = grow;
                bi = i;
            }
        }
        if (x0 < df_rects[bi].x0) df_rects[bi].x0 = x0;
        if (y0 < df_rects[bi].y0) df_rects[bi].y0 = y0;
        if (x1 > df_rects[bi].x1) df_rects[bi].x1 = x1;
        if (y1 > df_rects[bi].y1) df_rects[bi].y1 = y1;
    }
}

/* rows [y0, y1) may have changed: the first row that differed up to the end of its call, or a whole later call */
static void ch_rows(int64_t y0, int64_t y1)
{
    if (!ch_any || y0 < ch_y0) ch_y0 = y0;
    if (!ch_any || y1 > ch_y1) ch_y1 = y1;
    ch_any = 1;
}

/* A copy with a ternary operation. The source rectangle must lie inside the source surface (the caller checks: BitBlt "only does clipping on the destination DC"). The same surface as source and destination
 * is handled like memmove: the rows (and, in a row, the columns) are visited in the direction that does not overwrite what is still to be read. The unused byte of a 32-bit pixel is copied by a plain SRCCOPY
 * between two surfaces of the same format (bytes, decision 0111) and is 0 otherwise. */
typedef uint64_t ss_r_v2u64 __attribute__((vector_size(16), aligned(1)));
static const uint8_t ss_r_z16[16] = { 0 };

static inline __attribute__((always_inline)) int diff_vec_nz(ss_r_v2u64 d)
{
    return (d[0] | d[1]) != 0u;
}

static inline __attribute__((always_inline)) ss_r_v2u64 diff_load_px4(const uint8_t *p, ss_r_v2u64 vm, int mask_alpha)
{
    ss_r_v2u64 v;

    memcpy(&v, p, 16);
    if (mask_alpha) v &= vm;
    return v;
}

static inline __attribute__((always_inline)) void diff_blit_row(uint8_t *to, const uint8_t *from, int64_t x0, int64_t y, int64_t cnt, int mask_alpha)
{
    static const uint8_t keep3d[8] = { 0xFFu, 0xFFu, 0xFFu, 0x00u, 0xFFu, 0xFFu, 0xFFu, 0x00u };
    uint64_t m64;
    ss_r_v2u64 vm;
    const uint8_t *fp = from;
    uint8_t *tp = to;
    int64_t k = 0, span_x0 = 0, span_x1 = 0, gap = 0;
    int span_open = 0;

    memcpy(&m64, keep3d, 8);
    vm = (ss_r_v2u64){ m64, m64 };

    for (;;) {
        if (!span_open) {
            for (; k + 32 <= cnt; k += 32, fp += 128, tp += 128) {
                ss_r_v2u64 o, d;

                memcpy(&o, tp, 16);       d  = o ^ diff_load_px4(fp, vm, mask_alpha);
                memcpy(&o, tp + 16, 16);  d |= o ^ diff_load_px4(fp + 16, vm, mask_alpha);
                memcpy(&o, tp + 32, 16);  d |= o ^ diff_load_px4(fp + 32, vm, mask_alpha);
                memcpy(&o, tp + 48, 16);  d |= o ^ diff_load_px4(fp + 48, vm, mask_alpha);
                memcpy(&o, tp + 64, 16);  d |= o ^ diff_load_px4(fp + 64, vm, mask_alpha);
                memcpy(&o, tp + 80, 16);  d |= o ^ diff_load_px4(fp + 80, vm, mask_alpha);
                memcpy(&o, tp + 96, 16);  d |= o ^ diff_load_px4(fp + 96, vm, mask_alpha);
                memcpy(&o, tp + 112, 16); d |= o ^ diff_load_px4(fp + 112, vm, mask_alpha);
                if (__builtin_expect(diff_vec_nz(d), 0)) break;
            }
            for (; k + 16 <= cnt; k += 16, fp += 64, tp += 64) {
                ss_r_v2u64 o, v0, v1, v2, v3, d;

                v0 = diff_load_px4(fp, vm, mask_alpha);
                v1 = diff_load_px4(fp + 16, vm, mask_alpha);
                v2 = diff_load_px4(fp + 32, vm, mask_alpha);
                v3 = diff_load_px4(fp + 48, vm, mask_alpha);
                memcpy(&o, tp, 16);      d  = o ^ v0;
                memcpy(&o, tp + 16, 16); d |= o ^ v1;
                memcpy(&o, tp + 32, 16); d |= o ^ v2;
                memcpy(&o, tp + 48, 16); d |= o ^ v3;
                if (__builtin_expect(diff_vec_nz(d), 0)) {
                    memcpy(tp, &v0, 16);
                    memcpy(tp + 16, &v1, 16);
                    memcpy(tp + 32, &v2, 16);
                    memcpy(tp + 48, &v3, 16);
                    span_x0 = x0 + k;
                    span_x1 = x0 + k + 16;
                    span_open = 1;
                    gap = 0;
                    k += 16; fp += 64; tp += 64;
                    break;
                }
            }
            if (k + 16 > cnt && !span_open) break;
        }
        if (span_open) {
            for (; k + 16 <= cnt; k += 16, fp += 64, tp += 64) {
                ss_r_v2u64 o, v0, v1, v2, v3, d;

                v0 = diff_load_px4(fp, vm, mask_alpha);
                v1 = diff_load_px4(fp + 16, vm, mask_alpha);
                v2 = diff_load_px4(fp + 32, vm, mask_alpha);
                v3 = diff_load_px4(fp + 48, vm, mask_alpha);
                memcpy(&o, tp, 16);      d  = o ^ v0;
                memcpy(&o, tp + 16, 16); d |= o ^ v1;
                memcpy(&o, tp + 32, 16); d |= o ^ v2;
                memcpy(&o, tp + 48, 16); d |= o ^ v3;
                if (__builtin_expect(!diff_vec_nz(d), 1)) {
                    gap += 16;
                    if (gap >= 128) {
                        df_add_span(span_x0, y, span_x1, y + 1);
                        span_open = 0;
                        k += 16; fp += 64; tp += 64;
                        break;
                    }
                } else {
                    memcpy(tp, &v0, 16);
                    memcpy(tp + 16, &v1, 16);
                    memcpy(tp + 32, &v2, 16);
                    memcpy(tp + 48, &v3, 16);
                    span_x1 = x0 + k + 16;
                    gap = 0;
                }
            }
            if (k + 16 > cnt) break;
        }
    }
    for (; k + 4 <= cnt; k += 4, fp += 16, tp += 16) {
        ss_r_v2u64 vv = diff_load_px4(fp, vm, mask_alpha), vo, dd;

        memcpy(&vo, tp, 16);
        dd = vo ^ vv;
        if (!diff_vec_nz(dd)) {
            if (span_open) {
                gap += 4;
                if (gap >= 128) { df_add_span(span_x0, y, span_x1, y + 1); span_open = 0; }
            }
        } else {
            memcpy(tp, &vv, 16);
            if (!span_open) { span_x0 = x0 + k; span_open = 1; }
            span_x1 = x0 + k + 4;
            gap = 0;
        }
    }
    for (; k < cnt; k++, fp += 4, tp += 4) {
        uint32_t v, o;

        memcpy(&v, fp, 4);
        if (mask_alpha) v &= 0x00FFFFFFu;
        memcpy(&o, tp, 4);
        if (o == v) {
            if (span_open) {
                gap++;
                if (gap >= 128) { df_add_span(span_x0, y, span_x1, y + 1); span_open = 0; }
            }
        } else {
            memcpy(tp, &v, 4);
            if (!span_open) { span_x0 = x0 + k; span_open = 1; }
            span_x1 = x0 + k + 1;
            gap = 0;
        }
    }
    if (span_open) df_add_span(span_x0, y, span_x1, y + 1);
}

static void fast_mask_copy_row(uint8_t *to, const uint8_t *from, int64_t cnt)
{
    static const uint8_t keep3d[8] = { 0xFFu, 0xFFu, 0xFFu, 0x00u, 0xFFu, 0xFFu, 0xFFu, 0x00u };
    uint64_t m64;
    ss_r_v2u64 vm;
    int64_t k = 0;

    memcpy(&m64, keep3d, 8);
    vm = (ss_r_v2u64){ m64, m64 };
    for (; k + 16 <= cnt; k += 16, from += 64, to += 64) {
        ss_r_v2u64 v0, v1, v2, v3;

        memcpy(&v0, from, 16);      v0 &= vm; memcpy(to, &v0, 16);
        memcpy(&v1, from + 16, 16); v1 &= vm; memcpy(to + 16, &v1, 16);
        memcpy(&v2, from + 32, 16); v2 &= vm; memcpy(to + 32, &v2, 16);
        memcpy(&v3, from + 48, 16); v3 &= vm; memcpy(to + 48, &v3, 16);
    }
    for (; k + 4 <= cnt; k += 4, from += 16, to += 16) {
        ss_r_v2u64 v;

        memcpy(&v, from, 16);
        v &= vm;
        memcpy(to, &v, 16);
    }
    for (; k < cnt; k++, from += 4, to += 4) {
        uint32_t v;

        memcpy(&v, from, 4);
        v &= 0x00FFFFFFu;
        memcpy(to, &v, 4);
    }
}

static __attribute__((noinline)) uint64_t diff_blit_rect(const ss_rsurf *d, const ss_rsurf *s, const ss_rrect *r, int64_t dx, int64_t dy, int64_t sx, int64_t sy, int mask_alpha)
{
    int64_t cnt = r->x1 - r->x0, rows = r->y1 - r->y0;
    intptr_t dstep = d->bottom_up ? -(intptr_t)d->stride : (intptr_t)d->stride;
    intptr_t sstep = s->bottom_up ? -(intptr_t)s->stride : (intptr_t)s->stride;
    uint8_t *to = ss_r_row(d, (uint32_t)r->y0) + (uint64_t)r->x0 * 4u;
    const uint8_t *from = ss_r_row(s, (uint32_t)(sy + (r->y0 - dy))) + (uint64_t)(sx + (r->x0 - dx)) * 4u;
    int64_t y = r->y0;

    /* 32-point spread probe (4 rows x 8 cols): when a large rect is densely changed (fullscreen glass blur/fade
     * or scrolled canvas), bypass per-pixel dst read + XOR diff and stream directly to dst. Idle/topbar/meter
     * repaints fail the probe (< 3 spread rows differ) and keep exact span diffing. */
    if (rows >= 32 && cnt >= 64) {
        uint32_t mask = mask_alpha ? 0x00FFFFFFu : 0xFFFFFFFFu;
        int diff_rows = 0, diff_pts = 0;

        for (int pi = 0; pi < 4; pi++) {
            int64_t ri = (rows * (2 * pi + 1)) / 8;
            const uint8_t *tr = to + ri * dstep;
            const uint8_t *fr = from + ri * sstep;
            int row_hit = 0;

            for (int pj = 0; pj < 8; pj++) {
                int64_t ci = (cnt * (2 * pj + 1)) / 16;
                uint32_t dv, sv;

                memcpy(&dv, tr + (size_t)ci * 4u, 4);
                memcpy(&sv, fr + (size_t)ci * 4u, 4);
                if (dv != (sv & mask)) {
                    diff_pts++;
                    row_hit = 1;
                }
            }
            diff_rows += row_hit;
        }
        if (diff_rows >= 3 && diff_pts >= 16) {
            if (!mask_alpha) {
                if (!d->bottom_up && !s->bottom_up && (size_t)cnt * 4u == d->stride && (size_t)cnt * 4u == s->stride) {
                    memcpy(to, from, (size_t)rows * (size_t)cnt * 4u);
                } else {
                    for (int64_t i = 0; i < rows; i++, to += dstep, from += sstep)
                        memcpy(to, from, (size_t)cnt * 4u);
                }
            } else {
                for (int64_t i = 0; i < rows; i++, to += dstep, from += sstep)
                    fast_mask_copy_row(to, from, cnt);
            }
            df_add_span(r->x0, r->y0, r->x1, r->y1);
            return (uint64_t)rows * (uint64_t)cnt;
        }
    }
    for (int64_t i = 0; i < rows; i++, y++, to += dstep, from += sstep) {
        if (mask_alpha) diff_blit_row(to, from, r->x0, y, cnt, 1);
        else diff_blit_row(to, from, r->x0, y, cnt, 0);
    }
    return (uint64_t)rows * (uint64_t)cnt;
}

uint64_t ss_r_blit(const ss_rsurf *d, const ss_rrect *clip, int64_t dx, int64_t dy, int64_t w, int64_t h, const ss_rsurf *s, int64_t sx, int64_t sy, uint32_t idx, uint32_t pat)
{
    ss_rrect c = eff_clip(d, clip), r = { dx, dy, dx + w, dy + h };
    int same_surface = s && d->bits == s->bits;
    int bytes = s && idx == SS_R_SRCCOPY_IDX && ss_r_same_format(d, s) && d->bpp >= 8 && (d->bpp != 32 || (d->keep_x && s->keep_x));
    /* decision 0203 (always on since decision 0243): SRCCOPY between two direct 32-bit surfaces when `bytes` is false (a window surface or a DDB has no X byte to keep): the pixel loop below reads the three colour bytes
     * of the source pixel (ss_r_get: bytes 2, 1, 0) and writes them back (ss_r_put: bytes 0, 1, 2 and byte 3 = 0), i.e. dst = src & 0x00FFFFFF bytewise, whatever the masks of the two formats are (get/put ignore them).
     * The same walk (rows bottom-up when `down`, columns right-to-left when `back`) keeps the memmove behaviour of a copy inside one surface. */
    int fast = s && !bytes && idx == SS_R_SRCCOPY_IDX && d->bpp == 32 && s->bpp == 32 && ss_r_direct(d) && ss_r_direct(s);
    int us = ss_r_idx_uses_source(idx), ud = ss_r_idx_uses_dest(idx);
    int down = same_surface && dy > sy;
    int back = same_surface && dy == sy && dx > sx;
    uint64_t n = 0;
    int cmp;   /* decision 0245: this call compares what it writes (see ss_r_changed) */
    int diff;

    ss_r_clip(&r, &c);
    if (ss_r_empty(&r)) return 0;
    cmp = ch_active && !same_surface && d->bpp == 32 && (bytes || fast);
    if (ch_active && !cmp) ch_unknown = 1;
    if (cmp && ch_any) ch_rows(r.y0, r.y1);   /* alpha2b: a row has differed already: this call is copied as before and is all "may have changed" */
    diff = df_active && !same_surface && d->bpp == 32 && (bytes || fast);
    if (df_active && !diff) df_unknown = 1;
    if (diff) return diff_blit_rect(d, s, &r, dx, dy, sx, sy, bytes ? 0 : 1);
    for (int64_t i = 0; i < r.y1 - r.y0; i++) {
        int64_t y = down ? r.y1 - 1 - i : r.y0 + i;
        int64_t sy_ = sy + (y - dy);

        if (bytes && cmp && !ch_any) {
            typedef uint32_t ss_r_v4u __attribute__((vector_size(16), aligned(1)));
            uint8_t *to = ss_r_row(d, (uint32_t)y) + (uint64_t)r.x0 * 4u;
            const uint8_t *from = ss_r_row(s, (uint32_t)sy_) + (uint64_t)(sx + (r.x0 - dx)) * 4u;
            int64_t cnt = r.x1 - r.x0, k = 0;
            uint32_t acc = 0;
            ss_r_v4u vacc = { 0u, 0u, 0u, 0u };

            for (; k + 16 <= cnt; k += 16) {
                const uint8_t *fp = from + (uint64_t)k * 4u;
                uint8_t *tp = to + (uint64_t)k * 4u;
                ss_r_v4u v0, v1, v2, v3, o0, o1, o2, o3;

                memcpy(&v0, fp, 16);
                memcpy(&v1, fp + 16, 16);
                memcpy(&v2, fp + 32, 16);
                memcpy(&v3, fp + 48, 16);
                memcpy(&o0, tp, 16);
                memcpy(&o1, tp + 16, 16);
                memcpy(&o2, tp + 32, 16);
                memcpy(&o3, tp + 48, 16);
                vacc |= (o0 ^ v0) | (o1 ^ v1) | (o2 ^ v2) | (o3 ^ v3);
                memcpy(tp, &v0, 16);
                memcpy(tp + 16, &v1, 16);
                memcpy(tp + 32, &v2, 16);
                memcpy(tp + 48, &v3, 16);
            }
            for (; k + 4 <= cnt; k += 4) {
                ss_r_v4u vv, vo;

                memcpy(&vv, from + (uint64_t)k * 4u, 16);
                memcpy(&vo, to + (uint64_t)k * 4u, 16);
                vacc |= vo ^ vv;
                memcpy(to + (uint64_t)k * 4u, &vv, 16);
            }
            {
                acc = (uint32_t)(memcmp(&vacc, ss_r_z16, 16) != 0);
            }
            for (; k < cnt; k++) {
                uint32_t v, o;

                memcpy(&v, from + (uint64_t)k * 4u, 4);
                memcpy(&o, to + (uint64_t)k * 4u, 4);
                acc |= o ^ v;
                memcpy(to + (uint64_t)k * 4u, &v, 4);
            }
            if (acc) ch_rows(y, r.y1);
            n += (uint64_t)cnt;
            continue;
        }
        if (bytes) {
            uint32_t nb = d->bpp / 8u;
            uint8_t *to = ss_r_row(d, (uint32_t)y) + (uint64_t)r.x0 * nb;
            const uint8_t *from = ss_r_row(s, (uint32_t)sy_) + (uint64_t)(sx + (r.x0 - dx)) * nb;

            memmove(to, from, (size_t)(r.x1 - r.x0) * nb);
            n += (uint64_t)(r.x1 - r.x0);
            continue;
        }
        if (fast && cmp && !ch_any) {
            typedef uint32_t ss_r_v4u __attribute__((vector_size(16), aligned(1)));
            static const uint8_t keep3c[4] = { 0xFFu, 0xFFu, 0xFFu, 0x00u };
            uint32_t m, acc = 0;
            int64_t cnt = r.x1 - r.x0, k = 0;
            uint8_t *to = ss_r_row(d, (uint32_t)y) + (uint64_t)r.x0 * 4u;
            const uint8_t *from = ss_r_row(s, (uint32_t)sy_) + (uint64_t)(sx + (r.x0 - dx)) * 4u;
            ss_r_v4u vm, vacc = { 0u, 0u, 0u, 0u };

            memcpy(&m, keep3c, 4);
            vm = (ss_r_v4u){ m, m, m, m };
            for (; k + 16 <= cnt; k += 16) {
                const uint8_t *fp = from + (uint64_t)k * 4u;
                uint8_t *tp = to + (uint64_t)k * 4u;
                ss_r_v4u v0, v1, v2, v3, o0, o1, o2, o3;

                memcpy(&v0, fp, 16);
                memcpy(&v1, fp + 16, 16);
                memcpy(&v2, fp + 32, 16);
                memcpy(&v3, fp + 48, 16);
                v0 &= vm;
                v1 &= vm;
                v2 &= vm;
                v3 &= vm;
                memcpy(&o0, tp, 16);
                memcpy(&o1, tp + 16, 16);
                memcpy(&o2, tp + 32, 16);
                memcpy(&o3, tp + 48, 16);
                vacc |= (o0 ^ v0) | (o1 ^ v1) | (o2 ^ v2) | (o3 ^ v3);
                memcpy(tp, &v0, 16);
                memcpy(tp + 16, &v1, 16);
                memcpy(tp + 32, &v2, 16);
                memcpy(tp + 48, &v3, 16);
            }
            for (; k + 4 <= cnt; k += 4) {
                ss_r_v4u vv, vo;

                memcpy(&vv, from + (uint64_t)k * 4u, 16);
                vv &= vm;
                memcpy(&vo, to + (uint64_t)k * 4u, 16);
                vacc |= vo ^ vv;
                memcpy(to + (uint64_t)k * 4u, &vv, 16);
            }
            {
                acc = (uint32_t)(memcmp(&vacc, ss_r_z16, 16) != 0);
            }
            for (; k < cnt; k++) {
                uint32_t v, o;

                memcpy(&v, from + (uint64_t)k * 4u, 4);
                v &= m;
                memcpy(&o, to + (uint64_t)k * 4u, 4);
                acc |= o ^ v;
                memcpy(to + (uint64_t)k * 4u, &v, 4);
            }
            if (acc) ch_rows(y, r.y1);
            n += (uint64_t)cnt;
            continue;
        }
        if (fast) {
            typedef uint32_t ss_r_v4u __attribute__((vector_size(16), aligned(1)));
            static const uint8_t keep3[4] = { 0xFFu, 0xFFu, 0xFFu, 0x00u };
            uint32_t m, v;
            int64_t cnt = r.x1 - r.x0;
            uint8_t *to = ss_r_row(d, (uint32_t)y) + (uint64_t)r.x0 * 4u;
            const uint8_t *from = ss_r_row(s, (uint32_t)sy_) + (uint64_t)(sx + (r.x0 - dx)) * 4u;

            memcpy(&m, keep3, 4);
            if (back) {
                for (int64_t k = cnt - 1; k >= 0; k--) { memcpy(&v, from + (uint64_t)k * 4u, 4); v &= m; memcpy(to + (uint64_t)k * 4u, &v, 4); }
            } else {
                ss_r_v4u vm = { m, m, m, m };
                int64_t k = 0;

                for (; k + 16 <= cnt; k += 16) {
                    const uint8_t *fp = from + (uint64_t)k * 4u;
                    uint8_t *tp = to + (uint64_t)k * 4u;
                    ss_r_v4u v0, v1, v2, v3;

                    memcpy(&v0, fp, 16);
                    memcpy(&v1, fp + 16, 16);
                    memcpy(&v2, fp + 32, 16);
                    memcpy(&v3, fp + 48, 16);
                    v0 &= vm;
                    v1 &= vm;
                    v2 &= vm;
                    v3 &= vm;
                    memcpy(tp, &v0, 16);
                    memcpy(tp + 16, &v1, 16);
                    memcpy(tp + 32, &v2, 16);
                    memcpy(tp + 48, &v3, 16);
                }
                for (; k + 4 <= cnt; k += 4) {
                    ss_r_v4u vv;

                    memcpy(&vv, from + (uint64_t)k * 4u, 16);
                    vv &= vm;
                    memcpy(to + (uint64_t)k * 4u, &vv, 16);
                }
                for (; k < cnt; k++) { memcpy(&v, from + (uint64_t)k * 4u, 4); v &= m; memcpy(to + (uint64_t)k * 4u, &v, 4); }
            }
            n += (uint64_t)cnt;
            continue;
        }
        for (int64_t k = 0; k < r.x1 - r.x0; k++) {
            int64_t x = back ? r.x1 - 1 - k : r.x0 + k;
            uint32_t sc = 0, dc = 0;

            if (us) sc = src_color(d, s, sx + (x - dx), sy_);
            if (ud) dc = ss_r_get(d, (uint32_t)x, (uint32_t)y);
            ss_r_put(d, (uint32_t)x, (uint32_t)y, ss_r_rop3(idx, pat, sc, dc));
            n++;
        }
    }
    return n;
}

/* MaskBlt: the same walk as ss_r_blit with one ternary operation per pixel chosen by the mask bit ("A value of 1 in the mask ... indicates that the foreground raster operation code ... should be applied at that
 * location. A value of 0 ... the background"). The caller has checked that the mask covers the rectangle and that the source rectangle is inside the source. The overlapping case of one surface as source and destination
 * is handled as in ss_r_blit. */
uint64_t ss_r_maskblt(const ss_rsurf *d, const ss_rrect *clip, int64_t dx, int64_t dy, int64_t w, int64_t h, const ss_rsurf *s, int64_t sx, int64_t sy, const ss_rsurf *mask, int64_t mx, int64_t my, uint32_t fg, uint32_t bg, uint32_t pat)
{
    ss_rrect c = eff_clip(d, clip), r = { dx, dy, dx + w, dy + h };
    int same_surface = s && d->bits == s->bits;
    int down = same_surface && dy > sy;
    int back = same_surface && dy == sy && dx > sx;
    int us = ss_r_idx_uses_source(fg) || ss_r_idx_uses_source(bg);
    uint64_t n = 0;

    ss_r_clip(&r, &c);
    if (ss_r_empty(&r)) return 0;
    for (int64_t i = 0; i < r.y1 - r.y0; i++) {
        int64_t y = down ? r.y1 - 1 - i : r.y0 + i;

        for (int64_t k = 0; k < r.x1 - r.x0; k++) {
            int64_t x = back ? r.x1 - 1 - k : r.x0 + k;
            uint32_t m = ss_r_get(mask, (uint32_t)(mx + (x - dx)), (uint32_t)(my + (y - dy)));
            uint32_t idx = m ? fg : bg, sc = 0, dc = 0;

            if (us && ss_r_idx_uses_source(idx)) sc = src_color(d, s, sx + (x - dx), sy + (y - dy));
            if (ss_r_idx_uses_dest(idx)) dc = ss_r_get(d, (uint32_t)x, (uint32_t)y);
            ss_r_put(d, (uint32_t)x, (uint32_t)y, ss_r_rop3(idx, pat, sc, dc));
            n++;
        }
    }
    return n;
}

/* Stretching: the source rectangle (sx, sy, sw, sh) is mapped onto the destination rectangle (dx, dy, dw, dh); a negative extent is the mirror image (Learn StretchBlt: "If nWidthSrc and nWidthDest have
 * different signs, the function creates a mirror image"). Destination pixel i of a row covers the source columns [floor(i * |sw| / |dw|), floor((i + 1) * |sw| / |dw|)) of the source rectangle (at least one:
 * when enlarging a source pixel is repeated, "the pixel the centre falls on"); likewise for rows (S-stretch-groups: the pages do not say which source pixels a destination pixel stands for). When a group has
 * more than one pixel (a shrink) the stretching mode of the DC decides (Learn SetStretchBltMode): BLACKONWHITE "Performs a Boolean AND operation using the color values for the eliminated and existing pixels",
 * WHITEONBLACK the OR, COLORONCOLOR "Deletes the pixels" (the pixel under the centre of the destination pixel is kept), HALFTONE "The average color over the destination block of pixels approximates the color of the
 * source pixels" (S-stretch-halftone: the arithmetic mean of each colour channel of the group; the brush origin and the dithering of the real HALFTONE are not modelled). Source rectangles are inside the source. */
static uint32_t stretch_color(const ss_rsurf *d, const ss_rsurf *s, int64_t qx, int64_t qy, int64_t gx0, int64_t gx1, int64_t gy0, int64_t gy1, int64_t cx, int64_t cy, uint32_t mode)
{
    uint64_t n = 0, sr = 0, sg = 0, sb = 0;
    uint32_t acc = mode == 2 ? 0u : 0xFFFFFFu;

    if ((gx1 - gx0) * (gy1 - gy0) <= 1 || mode == 3) return src_color(d, s, qx + cx, qy + cy);
    for (int64_t y = gy0; y < gy1; y++)
        for (int64_t x = gx0; x < gx1; x++) {
            uint32_t c = src_color(d, s, qx + x, qy + y);

            if (mode == 1) acc &= c;
            else if (mode == 2) acc |= c;
            else {
                sr += c & 0xFFu;
                sg += (c >> 8) & 0xFFu;
                sb += (c >> 16) & 0xFFu;
                n++;
            }
        }
    if (mode == 1 || mode == 2) return acc;
    return (uint32_t)(sr / n) | ((uint32_t)(sg / n) << 8) | ((uint32_t)(sb / n) << 16);
}

uint64_t ss_r_stretch(const ss_rsurf *d, const ss_rrect *clip, int64_t dx, int64_t dy, int64_t dw, int64_t dh, const ss_rsurf *s, int64_t sx, int64_t sy, int64_t sw, int64_t sh, uint32_t idx, uint32_t pat, uint32_t mode)
{
    ss_rrect c = eff_clip(d, clip);
    int64_t adw = dw < 0 ? -dw : dw, adh = dh < 0 ? -dh : dh, asw = sw < 0 ? -sw : sw, ash = sh < 0 ? -sh : sh;
    int64_t ox = dw < 0 ? dx + dw : dx, oy = dh < 0 ? dy + dh : dy;         /* the destination rectangle, normalized */
    int64_t qx = sw < 0 ? sx + sw : sx, qy = sh < 0 ? sy + sh : sy;         /* the source rectangle, normalized */
    int mx = (dw < 0) != (sw < 0), my = (dh < 0) != (sh < 0);
    int us = ss_r_idx_uses_source(idx), ud = ss_r_idx_uses_dest(idx);
    ss_rrect r = { ox, oy, ox + adw, oy + adh };
    uint64_t n = 0;

    if (adw == 0 || adh == 0 || asw == 0 || ash == 0) return 0;
    ss_r_clip(&r, &c);
    if (ss_r_empty(&r)) return 0;
    for (int64_t y = r.y0; y < r.y1; y++) {
        int64_t iy = y - oy, gy0 = (iy * ash) / adh, gy1 = ((iy + 1) * ash) / adh, cy;

        if (gy1 <= gy0) gy1 = gy0 + 1;
        cy = ((2 * iy + 1) * ash) / (2 * adh);
        if (my) {
            int64_t t0 = ash - gy1, t1 = ash - gy0;

            gy0 = t0;
            gy1 = t1;
            cy = ash - 1 - cy;
        }
        for (int64_t x = r.x0; x < r.x1; x++) {
            int64_t ix = x - ox, gx0 = (ix * asw) / adw, gx1 = ((ix + 1) * asw) / adw, cx;
            uint32_t sc = 0, dcol = 0;

            if (gx1 <= gx0) gx1 = gx0 + 1;
            cx = ((2 * ix + 1) * asw) / (2 * adw);
            if (mx) {
                int64_t t0 = asw - gx1, t1 = asw - gx0;

                gx0 = t0;
                gx1 = t1;
                cx = asw - 1 - cx;
            }
            if (us) sc = stretch_color(d, s, qx, qy, gx0, gx1, gy0, gy1, cx, cy, mode);
            if (ud) dcol = ss_r_get(d, (uint32_t)x, (uint32_t)y);
            ss_r_put(d, (uint32_t)x, (uint32_t)y, ss_r_rop3(idx, pat, sc, dcol));
            n++;
        }
    }
    return n;
}

/* A one-pixel line from (x0, y0) up to, but not including, (x1, y1) (Learn LineTo: "up to, but not including, the specified point"; Lines: "The pixel located at the starting point is always included in the line, and
 * the pixel located at the ending point is always excluded"). Which pixels the GDI DDA picks between the two points is not on the pages ("a modified Bresenham ... does not round off to the nearest integer"):
 * S-line-dda: the integer Bresenham line of the longer axis, ties of the error term resolved toward the start, i.e. the pixel (x, y) with y = y0 + round_half_down((x - x0) * dy / dx) on an x-major line. */
uint64_t ss_r_line(const ss_rsurf *d, const ss_rrect *clip, int64_t x0, int64_t y0, int64_t x1, int64_t y1, uint32_t pen, uint32_t rop2)
{
    ss_rrect c = eff_clip(d, clip);
    int64_t dx = x1 - x0, dy = y1 - y0, adx = dx < 0 ? -dx : dx, ady = dy < 0 ? -dy : dy, len = adx > ady ? adx : ady;
    uint64_t n = 0;

    if (len == 0) return 0;
    if (len > SS_R_LINE_MAX) return 0;
    for (int64_t i = 0; i < len; i++) {
        int64_t x, y;

        if (adx >= ady) {
            int64_t t = i * ady, q = t / adx, rem = t % adx;

            if (2 * rem > adx) q++;
            x = x0 + (dx < 0 ? -i : i);
            y = y0 + (dy < 0 ? -q : q);
        } else {
            int64_t t = i * adx, q = t / ady, rem = t % ady;

            if (2 * rem > ady) q++;
            y = y0 + (dy < 0 ? -i : i);
            x = x0 + (dx < 0 ? -q : q);
        }
        if (x < c.x0 || x >= c.x1 || y < c.y0 || y >= c.y1) continue;
        if (rop2 != 11u) ss_r_put(d, (uint32_t)x, (uint32_t)y, ss_r_rop2(rop2, pen, ss_r_get(d, (uint32_t)x, (uint32_t)y)));
        n++;
    }
    return n;
}

/* ---- the drawing surfaces of top-level windows (R10 of docs/investigations/detach-window.md) ---- */

#define SURF_MAX_DIM 16384u

typedef struct {
    uint32_t lid;
    uint8_t live;
    uint32_t w, h;
    uint8_t *bits;
    ss_rsurf view;
    uint64_t writes, discards;
    int first_done;
} wsurf;

static wsurf **ws;                          /* each surface is its own allocation: a pointer to its view stays valid while others are made */
static uint32_t ws_n, ws_cap;
static uint64_t discarded_total;
static int discard_logged;
static int evidence_seen;
static char *evidence_text;

uint32_t ss_raster_surface_count(void)
{
    uint32_t n = 0;

    for (uint32_t i = 0; i < ws_n; i++) n += ws[i]->live;
    return n;
}

uint64_t ss_raster_discarded_count(void) { return discarded_total; }
int ss_raster_evidence_seen(void) { return evidence_seen; }

static wsurf *ws_find(uint32_t lid)
{
    for (uint32_t i = 0; i < ws_n; i++)
        if (ws[i]->live && ws[i]->lid == lid) return ws[i];
    return NULL;
}

static void ws_fill_view(wsurf *s)
{
    memset(&s->view, 0, sizeof s->view);
    s->view.bits = s->bits;
    s->view.width = s->w;
    s->view.height = s->h;
    s->view.stride = s->w * 4u;
    s->view.bpp = 32;
    s->view.comp = 0;
    s->view.bottom_up = 0;
}

/* Deferred surface retirement queue: keeps recently freed surface backing buffers alive across in-flight render-worker texSubImage2D uploads so window resize/destroy never triggers a UAF, while draining cleanly via atexit. */
#define SURF_RETIRE_SLOTS 8u
#define SURF_RETIRE_MAX_BYTES (UINT64_C(32) << 20)
static uint8_t *retire_ptr[SURF_RETIRE_SLOTS];
static uint64_t retire_sz[SURF_RETIRE_SLOTS];
static uint64_t retire_total;
static unsigned retire_head, retire_tail, retire_count;
static int retire_atexit_set;

static void retire_drain(void)
{
    while (retire_count > 0) {
        free(retire_ptr[retire_tail]);
        retire_ptr[retire_tail] = NULL;
        retire_total -= retire_sz[retire_tail];
        retire_sz[retire_tail] = 0;
        retire_tail = (retire_tail + 1u) % SURF_RETIRE_SLOTS;
        retire_count--;
    }
}

static void retire_bits(uint8_t *p, uint64_t bytes)
{
    if (!p) return;
    if (!retire_atexit_set) {
        retire_atexit_set = 1;
        atexit(retire_drain);
    }
    while (retire_count == SURF_RETIRE_SLOTS || (retire_count >= 2u && retire_total + bytes > SURF_RETIRE_MAX_BYTES)) {
        free(retire_ptr[retire_tail]);
        retire_ptr[retire_tail] = NULL;
        retire_total -= retire_sz[retire_tail];
        retire_sz[retire_tail] = 0;
        retire_tail = (retire_tail + 1u) % SURF_RETIRE_SLOTS;
        retire_count--;
    }
    retire_ptr[retire_head] = p;
    retire_sz[retire_head] = bytes;
    retire_total += bytes;
    retire_head = (retire_head + 1u) % SURF_RETIRE_SLOTS;
    retire_count++;
}

/* Made on first use; the pixels start as zero bytes (S-surface-init: the pages give no initial content for a window; zero is "black, unused byte 0" and is the colour the evidence rule calls background). A
 * window of another size than the surface it asks for keeps the overlapping pixels (a size change must not erase what was drawn: a choice, S-surface-resize). */
ss_rsurf *ss_raster_window_surface(uint32_t lid, uint32_t w, uint32_t h)
{
    wsurf *s = ws_find(lid);
    uint64_t bytes;
    uint8_t *nb;

    if (w == 0 || h == 0 || w > SURF_MAX_DIM || h > SURF_MAX_DIM) return NULL;
    bytes = (uint64_t)w * h * 4u;
    if (bytes >= UINT64_C(0x80000000)) return NULL;
    if (s && s->w == w && s->h == h) return &s->view;
    nb = (uint8_t *)calloc(1, (size_t)bytes);
    if (!nb) return NULL;
    if (s) {
        uint32_t cw = s->w < w ? s->w : w, ch = s->h < h ? s->h : h;

        for (uint32_t y = 0; y < ch; y++) memcpy(nb + (uint64_t)y * w * 4u, s->bits + (uint64_t)y * s->w * 4u, (size_t)cw * 4u);
        retire_bits(s->bits, (uint64_t)s->w * s->h * 4u);
    } else {
        if (ws_n == ws_cap) {
            uint32_t nc = ws_cap ? ws_cap * 2u : 8u;
            wsurf **n = (wsurf **)realloc(ws, (size_t)nc * sizeof *ws);

            if (!n) {
                free(nb);
                return NULL;
            }
            ws = n;
            ws_cap = nc;
        }
        s = (wsurf *)calloc(1, sizeof *s);
        if (!s) {
            free(nb);
            return NULL;
        }
        ws[ws_n++] = s;
        s->lid = lid;
        s->live = 1;
    }
    s->bits = nb;
    s->w = w;
    s->h = h;
    ws_fill_view(s);
    if (ss_win_surface_made) ss_win_surface_made(lid);
    return &s->view;
}

/* #1382: the live drawing surfaces, their number and bytes (for the stop line of ss_gdi.c, mem_why). */
void ss_raster_mem(uint64_t *n, uint64_t *bytes)
{
    uint32_t k;

    *n = 0;
    *bytes = 0;
    for (k = 0; k < ws_n; k++)
        if (ws[k]->live && ws[k]->bits) {
            (*n)++;
            *bytes += (uint64_t)ws[k]->w * ws[k]->h * 4u;
        }
}

void ss_raster_window_destroyed(uint32_t lid)
{
    wsurf *s = ws_find(lid);

    if (!s) return;
    retire_bits(s->bits, (uint64_t)s->w * s->h * 4u);
    s->bits = NULL;
    s->live = 0;
}

const ss_rsurf *ss_raster_surface_peek(uint32_t lid)
{
    wsurf *s = ws_find(lid);

    return s ? &s->view : NULL;
}

uint64_t ss_raster_nonzero_pixels(const ss_rsurf *s)
{
    uint64_t n = 0;

    if (!s || !s->bits || (s->bpp != 32 && s->bpp != 24)) return 0;
    for (uint32_t y = 0; y < s->height; y++) {
        const uint8_t *p = ss_r_row(s, y);

        for (uint32_t x = 0; x < s->width; x++, p += s->bpp / 8u)
            if (p[0] | p[1] | p[2]) n++;
    }
    return n;
}

typedef struct { uint32_t color; uint64_t n; } hist_ent;

static int hist_cmp(const void *a, const void *b)
{
    const hist_ent *x = (const hist_ent *)a, *y = (const hist_ent *)b;

    if (x->n != y->n) return x->n < y->n ? 1 : -1;
    return x->color < y->color ? -1 : x->color > y->color;
}

/* The histogram of the colours of a surface (COLORREF) in a table that doubles: returns the number of distinct colours and sorts the table by count, then by colour. */
static uint32_t histogram(const ss_rsurf *s, hist_ent **out)
{
    uint32_t cap = 1024, n = 0;
    hist_ent *t = (hist_ent *)calloc(cap, sizeof *t);
    uint32_t *slot = (uint32_t *)malloc((size_t)cap * 2u * sizeof *slot);
    uint32_t mask = cap * 2u - 1u;

    *out = NULL;
    if (!t || !slot) {
        free(t);
        free(slot);
        return 0;
    }
    memset(slot, 0xFF, (size_t)cap * 2u * sizeof *slot);
    for (uint32_t y = 0; y < s->height; y++)
        for (uint32_t x = 0; x < s->width; x++) {
            uint32_t c = ss_r_get(s, x, y), h = (c * 2654435761u) & mask;

            while (slot[h] != 0xFFFFFFFFu && t[slot[h]].color != c) h = (h + 1u) & mask;
            if (slot[h] == 0xFFFFFFFFu) {
                if (n == cap) {
                    hist_ent *nt = (hist_ent *)realloc(t, (size_t)cap * 2u * sizeof *t);
                    uint32_t *ns;

                    if (!nt) break;
                    t = nt;
                    cap *= 2u;
                    ns = (uint32_t *)realloc(slot, (size_t)cap * 2u * sizeof *slot);
                    if (!ns) break;
                    slot = ns;
                    mask = cap * 2u - 1u;
                    memset(slot, 0xFF, (size_t)cap * 2u * sizeof *slot);
                    for (uint32_t k = 0; k < n; k++) {
                        uint32_t hh = (t[k].color * 2654435761u) & mask;

                        while (slot[hh] != 0xFFFFFFFFu) hh = (hh + 1u) & mask;
                        slot[hh] = k;
                    }
                    h = (c * 2654435761u) & mask;
                    while (slot[h] != 0xFFFFFFFFu) h = (h + 1u) & mask;
                }
                t[n].color = c;
                t[n].n = 0;
                slot[h] = n++;
            }
            t[slot[h]].n++;
        }
    free(slot);
    qsort(t, n, sizeof *t, hist_cmp);
    *out = t;
    return n;
}

static int describe_view(FILE *f, uint32_t lid, const ss_rsurf *s, uint64_t writes)
{
    hist_ent *h = NULL;
    uint32_t nd = histogram(s, &h);
    uint64_t nz = ss_raster_nonzero_pixels(s);

    fprintf(f, "  surface of top-level window lid %u: %u x %u (BGRX 32-bit top-down), calls that wrote %" PRIu64 ", non-zero pixels %" PRIu64 " of %" PRIu64 ", distinct colours %u; top colours (COLORREF 0xBBGGRR: count):",
            (unsigned)lid, (unsigned)s->width, (unsigned)s->height, writes, nz, (uint64_t)s->width * s->height, (unsigned)nd);
    for (uint32_t k = 0; h && k < nd && k < 8u; k++) fprintf(f, " %#08x:%" PRIu64, (unsigned)h[k].color, h[k].n);
    fprintf(f, "\n");
    free(h);
    return 1;
}

int ss_raster_describe(FILE *f, uint32_t lid)
{
    wsurf *s = ws_find(lid);

    if (!s) return 0;
    return describe_view(f, lid, &s->view, s->writes);
}

void ss_raster_report(FILE *f)
{
    fprintf(f, "drawing surfaces (decision 0126): %u live, drawing calls discarded because the window was not visible %" PRIu64 "\n", (unsigned)ss_raster_surface_count(), discarded_total);
    for (uint32_t i = 0; i < ws_n; i++)
        if (ws[i]->live) describe_view(f, ws[i]->lid, &ws[i]->view, ws[i]->writes);
    if (evidence_text) fputs(evidence_text, f);
}

/* The first non-background pixel: when a window surface holds, for the first time, a pixel whose three colour bytes are not all 0 after a write, the window table and the summary of the surface are written (once
 * per run; the first surface only: a later surface's first pixel is not "the first"). */
void ss_raster_discarded(const char *api, uint32_t lid)
{
    discarded_total++;
    if (!discard_logged) {
        discard_logged = 1;
        fprintf(stderr, "first drawing call discarded because its window is not visible (decision 0126, S-draw-hidden): %s into the surface of top-level window lid %u; function entries since the program began: %" PRIu64 "\n",
                api ? api : "?", (unsigned)lid, trace_call_count ? trace_call_count() : (uint64_t)0);
    }
}

void ss_raster_wrote(const ss_rsurf *surf, ss_rrect r, const char *api)
{
    wsurf *s = NULL;
    char *buf = NULL;
    size_t len = 0;
    FILE *m;
    int any = 0;

    for (uint32_t i = 0; i < ws_n; i++)
        if (ws[i]->live && &ws[i]->view == surf) s = ws[i];
    if (!s) return;
    s->writes++;
    if (ss_desk_wrote) ss_desk_wrote(s->lid, r.x0, r.y0, r.x1, r.y1);   /* decision 0223: the desktop compositor (ss_desk.c) learns which part of a window's picture changed */
    if (ss_win_area_wrote) ss_win_area_wrote(s->lid, r);
    if (evidence_seen || s->first_done) {
        if (ss_thread_dwm_catchup && r.x1 > r.x0 && r.y1 > r.y0 &&
            (uint64_t)(r.x1 - r.x0) * (uint64_t)(r.y1 - r.y0) >= 65536u)
            ss_thread_dwm_catchup();
        return;
    }
    ss_r_clip(&r, &(ss_rrect){ 0, 0, (int64_t)s->w, (int64_t)s->h });
    for (int64_t y = r.y0; y < r.y1 && !any; y++) {
        const uint8_t *p = ss_r_row(&s->view, (uint32_t)y) + (uint64_t)r.x0 * 4u;

        for (int64_t x = r.x0; x < r.x1; x++, p += 4)
            if (p[0] | p[1] | p[2]) {
                any = 1;
                break;
            }
    }
    if (!any) return;
    s->first_done = 1;
    evidence_seen = 1;
    m = open_memstream(&buf, &len);
    if (!m) return;
    fprintf(m, "first non-background pixel on a drawing surface (decision 0126): written by %s into the surface of top-level window lid %u; function entries since the program began: %" PRIu64 "\n",
            api ? api : "?", (unsigned)s->lid, trace_call_count ? trace_call_count() : (uint64_t)0);
    if (ss_win_table_report) ss_win_table_report(m);
    fclose(m);
    evidence_text = buf;
    fputs(buf, stderr);
}

/* Decision 0129 (idle continuation): the logical ids of the live window surfaces, in the order the surfaces were made (at most `cap`); returns the number written. For the state signature of the harness (a hash of
 * every surface); it moves no state. */
uint32_t ss_raster_live_lids(uint32_t *out, uint32_t cap)
{
    uint32_t n = 0;

    for (uint32_t i = 0; i < ws_n && n < cap; i++)
        if (ws[i]->live) out[n++] = ws[i]->lid;
    return n;
}

/* ---- glyph coverage and the blend of a glyph (#1728, PROVISIONAL) ----
 * The area of a pixel covered by the outline is sampled on SS_R_SUB sub-scanlines per pixel row (each at the centre of its sub-row); on each sub-scanline the spans
 * inside the outline (nonzero winding, the TrueType rule) are summed per pixel with their exact width. The coverage is the sum over the sub-scanlines, divided by
 * the full sum and rounded to 0..255. The sub-scanline count is a choice without a source: the horizontal coverage is exact, the vertical one is sampled. */
#define SS_R_SUB 8
#define SS_R_FP 256

typedef struct {
    int64_t x;
    int dir;
} ss_rcross;

static int64_t ss_rdiv(int64_t a, int64_t b)
{
    if (b < 0) {
        a = -a;
        b = -b;
    }
    return a >= 0 ? (a + b / 2) / b : -((-a + b / 2) / b);
}

int ss_r_cover(const ss_redge *e, uint32_t n, uint32_t bw, uint32_t bh, uint8_t *mask)
{
    int64_t *acc = calloc((size_t)bw * bh, sizeof *acc), wmax = (int64_t)bw * SS_R_FP;
    ss_rcross *cr = malloc((n ? n : 1u) * sizeof *cr);
    int64_t full = (int64_t)SS_R_SUB * SS_R_FP;

    if (!acc || !cr) {
        free(acc);
        free(cr);
        return 0;
    }
    for (uint32_t row = 0; row < bh; row++) {
        for (uint32_t s = 0; s < SS_R_SUB; s++) {
            int64_t y = (int64_t)row * SS_R_FP + ((int64_t)s * SS_R_FP + SS_R_FP / 2) / SS_R_SUB;
            uint32_t nc = 0;
            int w = 0;

            for (uint32_t i = 0; i < n; i++) {
                const ss_redge *q = &e[i];
                int64_t lo, hi;

                if (q->y0 == q->y1) continue;
                lo = q->y0 < q->y1 ? q->y0 : q->y1;
                hi = q->y0 < q->y1 ? q->y1 : q->y0;
                if (y < lo || y >= hi) continue;
                cr[nc].x = q->x0 + ss_rdiv((y - q->y0) * (q->x1 - q->x0), q->y1 - q->y0);
                cr[nc].dir = q->y1 > q->y0 ? 1 : -1;
                nc++;
            }
            for (uint32_t i = 1; i < nc; i++) {
                ss_rcross t = cr[i];
                uint32_t j = i;

                while (j > 0 && cr[j - 1].x > t.x) {
                    cr[j] = cr[j - 1];
                    j--;
                }
                cr[j] = t;
            }
            for (uint32_t k = 0; k + 1 < nc; k++) {
                int64_t xa, xb;

                w += cr[k].dir;
                if (w == 0) continue;
                xa = cr[k].x < 0 ? 0 : cr[k].x;
                xb = cr[k + 1].x > wmax ? wmax : cr[k + 1].x;
                if (xb <= xa) continue;
                for (int64_t px = xa / SS_R_FP; px <= (xb - 1) / SS_R_FP; px++) {
                    int64_t lo = px * SS_R_FP > xa ? px * SS_R_FP : xa, hi = (px + 1) * SS_R_FP < xb ? (px + 1) * SS_R_FP : xb;

                    acc[(uint64_t)row * bw + (uint64_t)px] += hi - lo;
                }
            }
        }
    }
    for (uint64_t i = 0; i < (uint64_t)bw * bh; i++) {
        int64_t v = (acc[i] * 255 + full / 2) / full;

        mask[i] = (uint8_t)(v > 255 ? 255 : v);
    }
    free(acc);
    free(cr);
    return 1;
}

uint64_t ss_r_text_blend(const ss_rsurf *d, const ss_rrect *clip, int64_t dx, int64_t dy, uint32_t bw, uint32_t bh, const uint8_t *mask, uint32_t fg)
{
    ss_rrect c = eff_clip(d, clip), r = { dx, dy, dx + (int64_t)bw, dy + (int64_t)bh };
    uint64_t n = 0;

    ss_r_clip(&r, &c);
    if (ss_r_empty(&r)) return 0;
    for (int64_t y = r.y0; y < r.y1; y++) {
        for (int64_t x = r.x0; x < r.x1; x++) {
            uint32_t a = mask[(uint64_t)(y - dy) * bw + (uint64_t)(x - dx)], cref = fg;

            if (a == 0) continue;
            if (a < 255) {
                uint32_t dst = ss_r_get(d, (uint32_t)x, (uint32_t)y);

                cref = 0;
                for (unsigned sh = 0; sh < 24; sh += 8) {
                    uint32_t f = (fg >> sh) & 0xFFu, b = (dst >> sh) & 0xFFu;

                    cref |= ((f * a + b * (255u - a) + 127u) / 255u) << sh;
                }
            }
            ss_r_put(d, (uint32_t)x, (uint32_t)y, cref);
            n++;
        }
    }
    return n;
}
