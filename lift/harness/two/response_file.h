/* Issue #3048: the response file of the real modules (main_two's argument `@<file>`): one real module file per line, written by ss-build
 * (plugins.rs realmods_list). Its lines are read here, not with strtok, because the ':' list of the arguments is split by strtok in main.
 * A nested `@` is refused. Shared by main_two.c and its self-test (response_file_selftest.c, run by spec/plugin-rows.test.mjs). */
#pragma once

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* Appends the lines of the response file `path` to paths[*nreal], which holds at most `max` entries. CR, LF and CRLF end a line, an empty line is
 * skipped, and the last line needs no line end. Returns 0, or -1 with a message on stderr: the file cannot be read, a line starts with `@`, or the
 * list would pass `max`, or a read fails (ferror: not a file-end, so the list is not taken as complete). Each entry is a NUL-terminated part of a
 * buffer that is never freed (the process keeps it); a read failure frees it, since no entry of that file is added yet. */
static int response_file_add(const char *path, char **paths, int *nreal, int max)
{
    FILE *f = fopen(path, "rb");
    size_t n = 0, cap = 4096, got;
    char *buf, *p;
    if (!f) {
        fprintf(stderr, "the response file %s could not be opened\n", path);
        return -1;
    }
    buf = malloc(cap);
    if (!buf) {
        fclose(f);
        return -1;
    }
    for (;;) {
        if (cap - n < 2) {
            char *grown = realloc(buf, cap * 2);
            if (!grown) {
                free(buf);
                fclose(f);
                return -1;
            }
            buf = grown;
            cap *= 2;
        }
        got = fread(buf + n, 1, cap - n - 1, f);
        if (got == 0) break;
        n += got;
    }
    if (ferror(f)) {
        fprintf(stderr, "the response file %s could not be read\n", path);
        free(buf);
        fclose(f);
        return -1;
    }
    fclose(f);
    buf[n] = 0;
    for (p = buf; *p;) {
        char *end = p + strcspn(p, "\r\n");
        char saved = *end;
        *end = 0;
        if (*p) {
            if (*p == '@') {
                fprintf(stderr, "the response file %s names another response file (%s)\n", path, p);
                return -1;
            }
            if (*nreal == max) {
                fprintf(stderr, "more than %d real module files in %s\n", max, path);
                return -1;
            }
            paths[(*nreal)++] = p;
        }
        if (saved == 0) break;
        p = end + 1;
    }
    return 0;
}
