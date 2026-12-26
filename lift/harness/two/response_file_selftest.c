/* Self-test of response_file_add (Issue #3048; lift/harness/two/response_file.h): the reader of the response file of the real modules, which
 * main_two.c calls for the argument `@<file>`. It writes its own files into the directory that is its argument (which must exist), reads them
 * back, and prints "ok  <name>" or "FAIL <name>" per check. The expected lines are written out here, not read back from the code under test.
 * The exit code is the number of failures (0 = all passed). spec/plugin-rows.test.mjs compiles and runs it:
 *
 *   cc -std=c11 -Wall -Wextra -Werror -I lift/harness/two lift/harness/two/response_file_selftest.c -o $OUT/response_file_selftest && $OUT/response_file_selftest <existing dir>
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "response_file.h"

#define REAL_MAX 1024 /* main_two.c's MAIN_REAL_MAX */
#define SHORT_FMT "/data/f%03d.dll"
#define LONG_FMT "/data/long_realmod_name_with_a_long_stem_for_the_buffer_growth_%03d.dll"

static int failures;
static char dir[256];
static char *paths[REAL_MAX + 1];
static int nreal;

static void check(int cond, const char *name) {
    printf("%s %s\n", cond ? "ok  " : "FAIL", name);
    if (!cond) failures++;
}

/* the path of the file `name` in the directory (a static buffer) */
static const char *path_in(const char *name) {
    static char path[512];
    snprintf(path, sizeof path, "%s/%s", dir, name);
    return path;
}

/* entry i of the list is `want` */
static int is(int i, const char *want) {
    return i < nreal && strcmp(paths[i], want) == 0;
}

/* writes `len` bytes of `text` into the file `name`; -1 when it cannot be written */
static int write_file(const char *name, const char *text, size_t len) {
    FILE *f = fopen(path_in(name), "wb");
    if (!f) return -1;
    if (len && fwrite(text, 1, len, f) != len) {
        fclose(f);
        return -1;
    }
    return fclose(f) == 0 ? 0 : -1;
}

/* the text of `count` lines, each `fmt` with its index (one %03d) and a LF; *len is its length. Malloc'd. NULL when a line does not fit its room. */
static char *lines_of(int count, const char *fmt, size_t *len) {
    size_t cap = (size_t)count * 128 + 1, n = 0;
    char line[128];
    char *text = malloc(cap);
    if (!text) return NULL;
    for (int i = 0; i < count; i++) {
        int w = snprintf(line, sizeof line, fmt, i);
        if (w < 0 || (size_t)w >= sizeof line || (size_t)w + 2 > cap - n) {
            free(text);
            return NULL;
        }
        memcpy(text + n, line, (size_t)w);
        n += (size_t)w;
        text[n++] = '\n';
    }
    text[n] = 0;
    *len = n;
    return text;
}

/* writes the file `name` with `text`, then reads it as a response file of at most `max` entries */
static int write_and_read(const char *name, const char *text, int max) {
    nreal = 0;
    if (write_file(name, text, strlen(text)) != 0) return -100;
    return response_file_add(path_in(name), paths, &nreal, max);
}

int main(int argc, char **argv) {
    int rc;

    if (argc != 2) {
        fprintf(stderr, "usage: %s <existing dir>\n", argv[0]);
        return 64;
    }
    snprintf(dir, sizeof dir, "%s", argv[1]);

    rc = write_and_read("lf.list", "/data/a.dll\n/data/b.dll\n", REAL_MAX);
    check(rc == 0 && nreal == 2 && is(0, "/data/a.dll") && is(1, "/data/b.dll"), "LF: two lines are two files");
    rc = write_and_read("crlf.list", "/data/a.dll\r\n/data/b.dll\r\n", REAL_MAX);
    check(rc == 0 && nreal == 2 && is(0, "/data/a.dll") && is(1, "/data/b.dll"), "CRLF: the CR is not part of a file name");
    rc = write_and_read("no-newline.list", "/data/a.dll\n/data/b.dll", REAL_MAX);
    check(rc == 0 && nreal == 2 && is(1, "/data/b.dll"), "a last line with no line end is a file");
    rc = write_and_read("cr.list", "/data/a.dll\r/data/b.dll\r", REAL_MAX);
    check(rc == 0 && nreal == 2 && is(0, "/data/a.dll") && is(1, "/data/b.dll"), "CR alone ends a line");
    rc = write_and_read("blank.list", "\n/data/a.dll\n\n\r\n/data/b.dll\n\n", REAL_MAX);
    check(rc == 0 && nreal == 2 && is(0, "/data/a.dll") && is(1, "/data/b.dll"), "empty lines are skipped");
    rc = write_and_read("empty.list", "", REAL_MAX);
    check(rc == 0 && nreal == 0, "an empty file is no file");
    rc = write_and_read("nested.list", "/data/a.dll\n@/data/other.list\n", REAL_MAX);
    check(rc == -1, "a nested response file (a line starting with @) is refused");

    {
        size_t len = 0;
        char *text = lines_of(REAL_MAX, SHORT_FMT, &len);
        rc = text && write_file("full.list", text, len) == 0 ? (nreal = 0, response_file_add(path_in("full.list"), paths, &nreal, REAL_MAX)) : -100;
        check(rc == 0 && nreal == REAL_MAX && is(REAL_MAX - 1, "/data/f1023.dll"), "1024 lines (the realmod table's size) are all added");
        free(text);
    }
    {
        size_t len = 0;
        char *text = lines_of(REAL_MAX + 1, SHORT_FMT, &len);
        rc = text && write_file("over.list", text, len) == 0 ? (nreal = 0, response_file_add(path_in("over.list"), paths, &nreal, REAL_MAX)) : -100;
        check(rc == -1 && nreal == REAL_MAX, "1025 lines are refused: the list stops at 1024");
        free(text);
    }
    {
        /* 300 lines of about 70 bytes: the buffer grows past 4 KiB, and every line is read, in order */
        size_t len = 0;
        char *text = lines_of(300, LONG_FMT, &len);
        int in_order = 1;
        rc = text && write_file("long.list", text, len) == 0 ? (nreal = 0, response_file_add(path_in("long.list"), paths, &nreal, REAL_MAX)) : -100;
        for (int i = 0; i < nreal && i < 300; i++) {
            char want[160];
            snprintf(want, sizeof want, LONG_FMT, i);
            if (strcmp(paths[i], want) != 0) in_order = 0;
        }
        check(rc == 0 && nreal == 300 && in_order && len > 4096, "300 long lines (over 4 KiB) are all read, in order");
        free(text);
    }
    {
        /* the entries before the call are kept, and the file's lines are appended after them */
        paths[0] = "/data/x.dll";
        nreal = 1;
        rc = write_file("append.list", "/data/a.dll\n/data/b.dll\n", 24) == 0 ? response_file_add(path_in("append.list"), paths, &nreal, REAL_MAX) : -100;
        check(rc == 0 && nreal == 3 && is(0, "/data/x.dll") && is(2, "/data/b.dll"), "the lines are appended after the entries before them");
    }
    nreal = 0;
    check(response_file_add(path_in("no-such.list"), paths, &nreal, REAL_MAX) == -1, "a file that cannot be read is refused");
    nreal = 0;
    check(response_file_add(dir, paths, &nreal, REAL_MAX) == -1 && nreal == 0, "a read that fails (a directory) is refused, not taken as an empty list");
    return failures;
}
