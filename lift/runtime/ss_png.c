/* The PNG codec of the clipboard's bitmaps (ss_clip.c). Pure C: no runtime import, so the native test of app/test/unit/clip-png.test.ts links this file alone. */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "ss_png.h"

/* Learn, Portable Network Graphics: each row starts with its filter byte; the rows are one zlib stream (RFC 1950) of deflate blocks (RFC 1951); the chunks carry a
 * CRC-32 and the stream an Adler-32. A DIB of 24 or 32 bits a pixel gives RGB rows (its alpha byte is dropped); the rows of a DIB are bottom-up unless its height
 * is negative. Any other bitmap gives no PNG. */
static const uint8_t png_sig[8] = { 0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a };
#define PNG_MAX_PIXELS (1u << 26) /* 64 Mpixel (8192 x 8192): a clipboard bitmap of this runtime; its raw rows of RGBA are 256 MiB, the most the 32-bit heap is given */

static uint32_t dib_u32(const uint8_t *p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }
static uint32_t be_u32(const uint8_t *p) { return (uint32_t)p[3] | (uint32_t)p[2] << 8 | (uint32_t)p[1] << 16 | (uint32_t)p[0] << 24; }

static uint8_t *png_be32(uint8_t *o, uint32_t v)
{
    o[0] = (uint8_t)(v >> 24);
    o[1] = (uint8_t)(v >> 16);
    o[2] = (uint8_t)(v >> 8);
    o[3] = (uint8_t)v;
    return o + 4;
}

static void dib_le32(uint8_t *o, uint32_t v)
{
    o[0] = (uint8_t)v;
    o[1] = (uint8_t)(v >> 8);
    o[2] = (uint8_t)(v >> 16);
    o[3] = (uint8_t)(v >> 24);
}

/* CRC-32 (ISO 3309, the PNG chunk CRC) of n bytes, with the table of the polynomial made here */
static uint32_t png_crc(const uint8_t *p, uint64_t n)
{
    uint32_t tab[256], c = 0xffffffffu;
    uint64_t i;
    unsigned m, k;

    for (m = 0; m < 256; m++) {
        uint32_t r = m;
        for (k = 0; k < 8; k++) r = (r & 1u) ? (0xedb88320u ^ (r >> 1)) : (r >> 1);
        tab[m] = r;
    }
    for (i = 0; i < n; i++) c = tab[(c ^ p[i]) & 0xffu] ^ (c >> 8);
    return ~c;
}

/* Adler-32 (RFC 1950) of n bytes; the sums are reduced once per 5552 bytes, which keeps them within 32 bits */
static uint32_t png_adler(const uint8_t *p, uint64_t n)
{
    uint32_t a = 1, b = 0;
    uint64_t i = 0;

    while (i < n) {
        uint64_t end = n - i < 5552u ? n : i + 5552u;
        for (; i < end; i++) {
            a += p[i];
            b += a;
        }
        a %= 65521u;
        b %= 65521u;
    }
    return (b << 16) | a;
}

uint8_t *ss_png_from_dib(const uint8_t *d, uint64_t n, uint64_t *out_n)
{
    uint32_t size = n >= 40 ? dib_u32(d) : 0, comp, w, h;
    uint64_t bits, off, stride, raw_row, raw_n, blocks, z_n, total, sy, x, k;
    int32_t hs;
    int top_down;
    uint8_t *raw, *out, *o, *z, *p;

    if (size < 40 || n < size) return NULL;
    w = dib_u32(d + 4);
    hs = (int32_t)dib_u32(d + 8);
    bits = (uint64_t)(d[14] | d[15] << 8);
    comp = dib_u32(d + 16);
    if ((bits != 24 && bits != 32) || (comp != 0 && comp != 3) || (int32_t)w <= 0 || hs == 0) return NULL;
    /* BI_BITFIELDS is a 32-bit bitmap with the masks of BGRA only (the masks follow a 40-byte header, or are in its V4/V5 form) */
    if (comp == 3 && (bits != 32 || n < 52 || dib_u32(d + 40) != 0x00ff0000u || dib_u32(d + 44) != 0x0000ff00u || dib_u32(d + 48) != 0x000000ffu)) return NULL;
    top_down = hs < 0;
    h = (uint32_t)(top_down ? -(int64_t)hs : hs);
    if ((uint64_t)w * h > PNG_MAX_PIXELS) return NULL;
    off = size + ((comp == 3 && size == 40) ? 12u : 0u);
    stride = ((uint64_t)w * bits + 31u) / 32u * 4u;
    if (off + stride * h > n) return NULL;
    raw_row = 1u + 3u * (uint64_t)w;
    raw_n = raw_row * h;
    blocks = (raw_n + 65534u) / 65535u;
    z_n = 2u + raw_n + 5u * blocks + 4u;
    total = 57u + z_n;   /* the signature 8, IHDR 25, IDAT (12 + z_n), IEND 12 */
    if (z_n >= 0x7fffffffu || total > 0xffffffffu) return NULL;
    raw = malloc(raw_n);
    out = malloc(total);
    if (!raw || !out) {
        free(raw);
        free(out);
        return NULL;
    }
    for (sy = 0; sy < h; sy++) {
        const uint8_t *src = d + off + (top_down ? sy : h - 1 - sy) * stride;
        uint8_t *dst = raw + sy * raw_row;
        dst[0] = 0;
        for (x = 0; x < w; x++) {
            dst[1 + 3 * x] = src[bits / 8 * x + 2];
            dst[2 + 3 * x] = src[bits / 8 * x + 1];
            dst[3 + 3 * x] = src[bits / 8 * x];
        }
    }
    o = out;
    memcpy(o, png_sig, 8);
    o += 8;
    {
        uint8_t ihdr[13];
        png_be32(ihdr, w);
        png_be32(ihdr + 4, h);
        ihdr[8] = 8;   /* bit depth */
        ihdr[9] = 2;   /* colour type: RGB */
        ihdr[10] = 0;  /* compression: deflate */
        ihdr[11] = 0;  /* filter method 0 */
        ihdr[12] = 0;  /* no interlace */
        o = png_be32(o, 13);
        memcpy(o, "IHDR", 4);
        memcpy(o + 4, ihdr, 13);
        o = png_be32(o + 17, png_crc(o, 17));
    }
    o = png_be32(o, (uint32_t)z_n);
    memcpy(o, "IDAT", 4);
    z = o + 4;
    z[0] = 0x78;   /* zlib: deflate, a 32 KiB window */
    z[1] = 0x01;   /* no preset dictionary; FCHECK makes the header a multiple of 31 */
    p = z + 2;
    for (k = 0; k < blocks; k++) {
        uint64_t rest = raw_n - k * 65535u, left = rest < 65535u ? rest : 65535u;
        uint32_t nlen = (uint32_t)(~left) & 0xffffu;
        p[0] = (uint8_t)(k + 1 == blocks);   /* BFINAL; BTYPE 00: stored */
        p[1] = (uint8_t)left;
        p[2] = (uint8_t)(left >> 8);
        p[3] = (uint8_t)nlen;
        p[4] = (uint8_t)(nlen >> 8);
        memcpy(p + 5, raw + k * 65535u, left);
        p += 5 + left;
    }
    p = png_be32(p, png_adler(raw, raw_n));
    png_be32(p, png_crc(o, 4 + z_n));
    o = p + 4;
    o = png_be32(o, 0);
    memcpy(o, "IEND", 4);
    png_be32(o + 4, png_crc(o, 4));
    free(raw);
    *out_n = total;
    return out;
}

/* ---- The PNG as a DIB: inflate (RFC 1951, the decoding of puff.c), the filters of each row, then the rows as a 24-bit DIB ---- */

typedef struct {
    const uint8_t *src;
    uint64_t n, pos;
    uint32_t bits;
    unsigned cnt;
    uint8_t *out;
    uint64_t cap, o;
    int err;
} inf_s;

/* a canonical Huffman code: the count of each length and the symbols by length */
typedef struct {
    uint16_t count[16];
    uint16_t symbol[288];
} inf_h;

static const uint16_t len_base[29] = { 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258 };
static const uint8_t len_extra[29] = { 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0 };
static const uint16_t dist_base[30] = { 1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577 };
static const uint8_t dist_extra[30] = { 0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13 };
static const uint8_t clen_order[19] = { 16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15 };

static int inf_bit(inf_s *s)
{
    int b;

    if (s->cnt == 0) {
        if (s->pos >= s->n) {
            s->err = 1;
            return 0;
        }
        s->bits = s->src[s->pos++];
        s->cnt = 8;
    }
    b = (int)(s->bits & 1u);
    s->bits >>= 1;
    s->cnt--;
    return b;
}

static uint32_t inf_get(inf_s *s, unsigned k)
{
    uint32_t v = 0;
    unsigned i;

    for (i = 0; i < k; i++) v |= (uint32_t)inf_bit(s) << i;
    return v;
}

static void inf_build(inf_h *h, const uint8_t *len, unsigned n)
{
    uint16_t offs[16];
    unsigned i;

    memset(h->count, 0, sizeof h->count);
    for (i = 0; i < n; i++) h->count[len[i]]++;
    h->count[0] = 0;
    offs[1] = 0;
    for (i = 1; i < 15; i++) offs[i + 1] = (uint16_t)(offs[i] + h->count[i]);
    for (i = 0; i < n; i++)
        if (len[i]) h->symbol[offs[len[i]]++] = (uint16_t)i;
}

/* the next symbol of a code; -1 when the bits are no code of it */
static int inf_sym(inf_s *s, const inf_h *h)
{
    int code = 0, first = 0, index = 0, len;

    for (len = 1; len < 16; len++) {
        int count;

        code |= inf_bit(s);
        count = h->count[len];
        if (code - count < first) return h->symbol[index + (code - first)];
        index += count;
        first += count;
        first <<= 1;
        code <<= 1;
    }
    return -1;
}

static void inf_codes(inf_s *s, const inf_h *lit, const inf_h *dst)
{
    for (;;) {
        int sym = inf_sym(s, lit);
        uint64_t len, dist, k;
        int ds;

        if (sym < 0 || s->err) {
            s->err = 1;
            return;
        }
        if (sym < 256) {
            if (s->o >= s->cap) {
                s->err = 1;
                return;
            }
            s->out[s->o++] = (uint8_t)sym;
            continue;
        }
        if (sym == 256) return;
        sym -= 257;
        if (sym >= 29) {
            s->err = 1;
            return;
        }
        len = len_base[sym] + inf_get(s, len_extra[sym]);
        ds = inf_sym(s, dst);
        if (ds < 0 || ds >= 30) {
            s->err = 1;
            return;
        }
        dist = dist_base[ds] + inf_get(s, dist_extra[ds]);
        if (dist > s->o || len > s->cap - s->o) {
            s->err = 1;
            return;
        }
        for (k = 0; k < len; k++, s->o++) s->out[s->o] = s->out[s->o - dist];
    }
}

static void inf_stored(inf_s *s)
{
    uint32_t len, nlen;

    s->cnt = 0;   /* the rest of the byte is dropped: a stored block starts at a byte */
    if (s->pos + 4 > s->n) {
        s->err = 1;
        return;
    }
    len = (uint32_t)s->src[s->pos] | (uint32_t)s->src[s->pos + 1] << 8;
    nlen = (uint32_t)s->src[s->pos + 2] | (uint32_t)s->src[s->pos + 3] << 8;
    s->pos += 4;
    if (len != (~nlen & 0xffffu) || len > s->n - s->pos || len > s->cap - s->o) {
        s->err = 1;
        return;
    }
    memcpy(s->out + s->o, s->src + s->pos, len);
    s->pos += len;
    s->o += len;
}

static void inf_fixed(inf_s *s)
{
    uint8_t lens[288];
    inf_h lit, dst;
    unsigned i;

    for (i = 0; i < 144; i++) lens[i] = 8;
    for (; i < 256; i++) lens[i] = 9;
    for (; i < 280; i++) lens[i] = 7;
    for (; i < 288; i++) lens[i] = 8;
    inf_build(&lit, lens, 288);
    for (i = 0; i < 30; i++) lens[i] = 5;
    inf_build(&dst, lens, 30);
    inf_codes(s, &lit, &dst);
}

static void inf_dynamic(inf_s *s)
{
    uint8_t lens[286 + 30], cl[19];
    inf_h clh, lit, dst;
    unsigned nlen, ndist, ncode, index = 0, i;

    nlen = inf_get(s, 5) + 257;
    ndist = inf_get(s, 5) + 1;
    ncode = inf_get(s, 4) + 4;
    if (nlen > 286 || ndist > 30) {
        s->err = 1;
        return;
    }
    memset(cl, 0, sizeof cl);
    for (i = 0; i < ncode; i++) cl[clen_order[i]] = (uint8_t)inf_get(s, 3);
    inf_build(&clh, cl, 19);
    while (index < nlen + ndist) {
        int sym = inf_sym(s, &clh);
        unsigned rep = 1;
        uint8_t val = 0;

        if (sym < 0 || s->err) {
            s->err = 1;
            return;
        }
        if (sym < 16) {
            lens[index++] = (uint8_t)sym;
            continue;
        }
        if (sym == 16) {
            if (index == 0) {
                s->err = 1;
                return;
            }
            val = lens[index - 1];
            rep = 3 + inf_get(s, 2);
        } else if (sym == 17) {
            rep = 3 + inf_get(s, 3);
        } else {
            rep = 11 + inf_get(s, 7);
        }
        if (index + rep > nlen + ndist) {
            s->err = 1;
            return;
        }
        while (rep--) lens[index++] = val;
    }
    inf_build(&lit, lens, nlen);
    inf_build(&dst, lens + nlen, ndist);
    inf_codes(s, &lit, &dst);
}

/* the deflate blocks from s->src (the zlib header is past) into s->out; 0 on an error or a short output */
static int inf_run(inf_s *s)
{
    int last;

    do {
        last = (int)inf_get(s, 1);
        switch (inf_get(s, 2)) {
        case 0: inf_stored(s); break;
        case 1: inf_fixed(s); break;
        case 2: inf_dynamic(s); break;
        default: s->err = 1; break;
        }
        if (s->err) return 0;
    } while (!last);
    return s->o == s->cap;
}

static uint8_t paeth(int a, int b, int c)
{
    int p = a + b - c, pa = abs(p - a), pb = abs(p - b), pc = abs(p - c);

    if (pa <= pb && pa <= pc) return (uint8_t)a;
    return (uint8_t)(pb <= pc ? b : c);
}

/* the filter of a row (raw is reconstructed in place: a row is final before the next one reads it) */
static int png_unfilter(uint8_t *raw, uint64_t h, uint64_t stride, uint64_t bpp, uint64_t raw_row)
{
    uint64_t y, x;

    for (y = 0; y < h; y++) {
        uint8_t *row = raw + y * raw_row + 1, *prev = y ? row - raw_row : NULL;
        uint8_t f = raw[y * raw_row];

        if (f > 4) return 0;
        for (x = 0; x < stride; x++) {
            int a = x >= bpp ? row[x - bpp] : 0, b = prev ? prev[x] : 0, c = (prev && x >= bpp) ? prev[x - bpp] : 0;
            int pred = f == 0 ? 0 : f == 1 ? a : f == 2 ? b : f == 3 ? (a + b) / 2 : paeth(a, b, c);
            row[x] = (uint8_t)(row[x] + pred);
        }
    }
    return 1;
}

uint8_t *ss_png_to_dib(const uint8_t *p, uint64_t n, uint64_t *out_n)
{
    uint64_t pos = 8, zn = 0, ch = 0, stride, raw_row, raw_n, dstride, dib_n;
    uint32_t w = 0, h = 0;
    int have_hdr = 0, ct = 0;
    uint8_t *z, *raw, *dib, *o;
    inf_s s;

    if (n < 8 + 12 || memcmp(p, png_sig, 8) != 0) return NULL;
    /* the chunks are walked twice: the IHDR is checked and the IDAT bytes counted first, so nothing is allocated for a bitmap that is refused; then the IDAT bytes are copied */
    while (pos + 12 <= n) {
        uint64_t len = be_u32(p + pos);
        const uint8_t *type = p + pos + 4, *data = p + pos + 8;

        if (len > n - pos - 12) break;
        if (memcmp(type, "IHDR", 4) == 0 && len == 13) {
            w = be_u32(data);
            h = be_u32(data + 4);
            ct = data[9];
            if (data[8] != 8 || (ct != 0 && ct != 2 && ct != 6) || data[12] != 0 || w == 0 || h == 0 || (uint64_t)w * h > PNG_MAX_PIXELS) return NULL;
            have_hdr = 1;
        } else if (memcmp(type, "IDAT", 4) == 0) {
            zn += len;
        } else if (memcmp(type, "IEND", 4) == 0) {
            break;
        }
        pos += 12 + len;
    }
    if (!have_hdr || zn < 2) return NULL;
    z = malloc(zn);
    if (!z) return NULL;
    zn = 0;
    for (pos = 8; pos + 12 <= n;) {
        uint64_t len = be_u32(p + pos);
        const uint8_t *type = p + pos + 4;

        if (len > n - pos - 12 || memcmp(type, "IEND", 4) == 0) break;
        if (memcmp(type, "IDAT", 4) == 0) {
            memcpy(z + zn, p + pos + 8, len);
            zn += len;
        }
        pos += 12 + len;
    }
    ch = ct == 0 ? 1 : ct == 2 ? 3 : 4;
    stride = (uint64_t)w * ch;
    raw_row = 1u + stride;
    raw_n = raw_row * h;
    if ((z[0] & 0x0fu) != 8 || (z[0] >> 4) > 7 || ((z[0] << 8) | z[1]) % 31 != 0 || (z[1] & 0x20u)) {
        free(z);
        return NULL;
    }
    raw = malloc(raw_n);
    if (!raw) {
        free(z);
        return NULL;
    }
    memset(&s, 0, sizeof s);
    s.src = z + 2;
    s.n = zn - 2;
    s.out = raw;
    s.cap = raw_n;
    if (!inf_run(&s) || !png_unfilter(raw, h, stride, ch, raw_row)) {
        free(z);
        free(raw);
        return NULL;
    }
    free(z);
    dstride = ((uint64_t)w * 3 + 3) / 4 * 4;
    dib_n = 40 + dstride * h;
    dib = malloc(dib_n);
    if (!dib) {
        free(raw);
        return NULL;
    }
    dib_le32(dib, 40);
    dib_le32(dib + 4, w);
    dib_le32(dib + 8, h);
    dib[12] = 1;
    dib[13] = 0;
    dib[14] = 24;
    dib[15] = 0;
    dib_le32(dib + 16, 0);
    dib_le32(dib + 20, (uint32_t)(dstride * h));
    dib_le32(dib + 24, 0);
    dib_le32(dib + 28, 0);
    dib_le32(dib + 32, 0);
    dib_le32(dib + 36, 0);
    {
        uint64_t y, x;
        for (y = 0; y < h; y++) {
            const uint8_t *src = raw + y * raw_row + 1;
            uint8_t *dst = dib + 40 + (h - 1 - y) * dstride;
            memset(dst, 0, dstride);
            for (x = 0; x < w; x++) {
                o = dst + 3 * x;
                if (ct == 0) {
                    o[0] = o[1] = o[2] = src[x];
                } else {
                    o[0] = src[ch * x + 2];
                    o[1] = src[ch * x + 1];
                    o[2] = src[ch * x];
                }
            }
        }
    }
    free(raw);
    *out_n = dib_n;
    return dib;
}
