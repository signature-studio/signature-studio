/* The clipboard's PNG codec (lift/runtime/ss_png.c), run natively by app/test/unit/clip-png.test.ts: `enc in.dib out.png` makes the PNG of a DIB file, and
 * `dec in.png out.dib` makes the DIB of a PNG file. The test checks the bytes of both results against the pixels it made, with its own decoder and CRC. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_png.h"

static uint8_t *slurp(const char *path, uint64_t *n)
{
    FILE *f = fopen(path, "rb");
    uint8_t *b;
    long len;

    if (!f) return NULL;
    if (fseek(f, 0, SEEK_END) != 0) { fclose(f); return NULL; }
    len = ftell(f);
    if (len < 0 || fseek(f, 0, SEEK_SET) != 0) { fclose(f); return NULL; }
    b = malloc(len ? (size_t)len : 1);
    if (!b || fread(b, 1, (size_t)len, f) != (size_t)len) { free(b); fclose(f); return NULL; }
    fclose(f);
    *n = (uint64_t)len;
    return b;
}

int main(int argc, char **argv)
{
    uint64_t n = 0, m = 0;
    uint8_t *in, *out;
    FILE *f;

    if (argc != 4) return 2;
    in = slurp(argv[2], &n);
    if (!in) return 3;
    if (strcmp(argv[1], "enc") == 0) out = ss_png_from_dib(in, n, &m);
    else if (strcmp(argv[1], "dec") == 0) out = ss_png_to_dib(in, n, &m);
    else return 2;
    free(in);
    if (!out) return 4;
    f = fopen(argv[3], "wb");
    if (!f || fwrite(out, 1, (size_t)m, f) != (size_t)m) return 5;
    fclose(f);
    free(out);
    return 0;
}
