/* The CRT's fd and FILE layer for api-ms-win-crt-stdio-l1-1-0.dll (ss_ucrt_stdio.c). A CRT fd and a FILE are the index of one stream in a table of
 * SS_UCRT_STREAMS entries: fd 0, 1 and 2 are the standard streams, and __acrt_iob_func(0 to 2) gives their FILE. A FILE token is
 * SS_UCRT_FILE_BASE + 8 * (index + 1); the guest does not read a FILE (the UCRT keeps its fields private), so no memory is mapped there.
 * A file stream reads and writes the virtual volume through ss_vfs_crt_* (ss_vfs.h); the host file system is not touched. stdout and stderr
 * are written to the engine's stderr. stdin is at its end (ungetc can push back onto it). The bytes pushed back by ungetc (up to the 4 bytes of pb) are read first by
 * _read, fread, getc and fgets; a successful seek or a write drops them. The writes are not buffered (setvbuf answers 0 and keeps no buffer).
 * A text stream (no _O_BINARY, an fopen mode without b, or _setmode to _O_TEXT) reads CR LF as LF and writes LF as CR LF. A narrow name is code page 1252
 * (cp1252_unit). The scanf functions read the buffer in place (ss_ucrt_stdio.c, the scanf engine). The fopen letters N, R, S and T are
 * access hints and change nothing. _O_TEMPORARY and the fopen letter D remove the file at its last close (ss_vfs_crt_open, temp).
 * The wide text modes (_O_WTEXT and _O_U16TEXT: UTF-16 units, the CR LF pair of units reads as LF and LF as the pair of units CR LF; _O_U8TEXT: the text of the
 * bytes, as _O_TEXT) and the fopen encoding (ccs=UNICODE or UTF-16LE, ccs=UTF-8) are set by _open, _wopen, _wfopen, fopen and _setmode. A file opened with ccs= gets
 * a byte order mark when it is empty at the open, and a file that starts with one is read after it (bom_apply). The narrow byte functions (fputs, fwrite, fgets, fread,
 * getc, _read, _write) convert the text of such a stream: a narrow byte (code page 1252) is written as a UTF-16 unit or as its UTF-8 sequence, and a read maps a unit
 * or a UTF-8 sequence back to code page 1252, where a character that the code page lacks (and a malformed UTF-8 sequence) reads as '?'. A mode that is not one of
 * these is an errno (EINVAL), not a stop. A name past the limit is an errno (EINVAL), not a stop; a NULL pointer is a broken pointer and stops the run.
 * A closed slot is reused by the next open (the lowest free fd, as in the CRT), so an fd or a FILE used after its close may name another stream; C leaves that undefined.
 * Each import handler sets the result in R[0] and leaves the guest return address on the stack, as in ss_imports.h. */
#pragma once

#include <stdint.h>

#define SS_UCRT_FILE_BASE UINT64_C(0x7FFC00000000)
#define SS_UCRT_STREAMS 64

/* The errno of the last failure of this layer (the CRT's _errno is not in this layer; a test reads it here). */
int ss_ucrt_errno(void);
/* Sets the errno of this layer (the other api-ms-win-crt answers of ss_crt_vital.c report their failures through it). */
void ss_ucrt_set_errno(int e);

/* api-ms-win-crt-stdio-l1-1-0.dll handlers. */
void ss_imp___acrt_iob_func(void);
void ss_imp__fileno(void);
void ss_imp__wfopen(void);
void ss_imp__open(void);
void ss_imp__wopen(void);
void ss_imp__close(void);
void ss_imp__dup(void);
void ss_imp__dup2(void);
void ss_imp__open_osfhandle(void);
void ss_imp__get_osfhandle(void);
void ss_imp__chsize_s(void);
void ss_imp__locking(void);
void ss_imp__read(void);
void ss_imp__write(void);
void ss_imp__lseek(void);
void ss_imp__lseeki64(void);
void ss_imp__commit(void);
void ss_imp__isatty(void);
void ss_imp__setmode(void);
void ss_imp__kbhit(void);
void ss_imp_fclose(void);
void ss_imp_fflush(void);
void ss_imp_feof(void);
void ss_imp_ferror(void);
void ss_imp_clearerr(void);
void ss_imp_fread(void);
void ss_imp_fwrite(void);
void ss_imp_fputs(void);
void ss_imp_fputc(void);
void ss_imp_puts(void);
void ss_imp_fgets(void);
void ss_imp_getc(void);
void ss_imp_ungetc(void);
void ss_imp_rewind(void);
void ss_imp_ftell(void);
void ss_imp_setvbuf(void);
void ss_imp___stdio_common_vfprintf(void);
void ss_imp___stdio_common_vsprintf(void);
void ss_imp___stdio_common_vsprintf_s(void);
void ss_imp___stdio_common_vswprintf(void);
void ss_imp___stdio_common_vsscanf(void);
void ss_imp___stdio_common_vswscanf(void);
void ss_imp__errno(void);
void ss_imp_fopen(void);
void ss_imp__fdopen(void);
void ss_imp_fseek(void);
void ss_imp__fseeki64(void);
void ss_imp__ftelli64(void);

/* api-ms-win-crt-filesystem-l1-1-0.dll: the two functions that python312.dll imports from it, _umask and _wstat64i32. The io.h functions (_open, _read, ...) are imports from api-ms-win-crt-stdio-l1-1-0.dll, so they are in the stdio-l1 list above. */
void ss_imp__umask(void);
void ss_imp__wstat64i32(void);
