/* The PNG codec of the clipboard's bitmaps (ss_clip.c, ss_png.c). Both functions return a malloc'd block (its size in *out_n) or NULL. Included once per unit: no guard. */
#include <stdint.h>

/* the PNG of a DIB of 24 or 32 bits a pixel (BI_RGB, or BI_BITFIELDS with the BGRA masks) of n bytes */
uint8_t *ss_png_from_dib(const uint8_t *d, uint64_t n, uint64_t *out_n);

/* the 24-bit DIB (BI_RGB, bottom-up) of a PNG of n bytes: 8 bits a channel, grey, RGB or RGBA, not interlaced */
uint8_t *ss_png_to_dib(const uint8_t *p, uint64_t n, uint64_t *out_n);
