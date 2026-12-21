/* The GL state ledger: the producer's copy of the GL state that a reader who joins late (or after a WebGL context restore) needs, kept in memory the caller supplies (see ss_gl_state.c). The ledger holds the records of keys (kind, id)
 * and replays them, in the order the keys were first put, into a GL command ring (ss_gl_ring.h). The record bytes are opaque to the ledger. Plain C11, no thread, no atomics: the ledger is used by the producer thread only, the thread that puts into the ring.
 *
 * The layout is the native one (the ledger is never read by JavaScript): a header of four uint32 fields, then max_keys key entries, then the record data of cap bytes; the data area takes all the memory that is left after the header and the entries.
 * The records are packed in key order, so the free room is always the end of the data area. A put that changes the length of a record moves the records after it. */
#pragma once

#include <stddef.h>
#include <stdint.h>

#include "ss_gl_ring.h"

#define SS_GL_STATE_OK           0
#define SS_GL_STATE_FULL         (-1)   /* no room for the record (the data would not fit even after packing), or a new key with max_keys keys already in the ledger; nothing is changed */
#define SS_GL_STATE_TOO_LARGE    (-2)   /* the record is longer than the whole data area; nothing is changed */

typedef struct {
    uint32_t kind;
    uint32_t id;
    uint32_t off;          /* where the record starts, from the start of the data area */
    uint32_t len;          /* the record length in bytes (0 is a record too) */
} ss_gl_state_key_t;

typedef struct {
    uint32_t max_keys;     /* the number of key entries the ledger has room for */
    uint32_t n_keys;       /* the number of keys in use: keys[0 .. n_keys) in the order they were first put */
    uint32_t cap;          /* bytes of record data */
    uint32_t used;         /* bytes of record data in use: the records are packed from the start of the data area */
    ss_gl_state_key_t keys[];   /* max_keys entries; the data area follows them */
} ss_gl_state_t;

/* Makes an empty ledger in mem, which must hold the header, max_keys entries and at least one byte of record data. Returns NULL when mem is NULL or not 8-byte aligned, when max_keys is 0, or when mem_bytes is too small for that. */
ss_gl_state_t *ss_gl_state_init(void *mem, uint32_t mem_bytes, uint32_t max_keys);

/* Sets the record of key (kind, id) to rec (len bytes, len may be 0). A put to a key that is in the ledger replaces its record and keeps its place in the replay order; a put to a new key adds it at the end.
 * Returns SS_GL_STATE_OK, SS_GL_STATE_FULL or SS_GL_STATE_TOO_LARGE. */
int ss_gl_state_put(ss_gl_state_t *s, uint32_t kind, uint32_t id, const void *rec, uint32_t len);

/* Removes key (kind, id) and its record; the other keys keep their order. A key that is not in the ledger is ignored. */
void ss_gl_state_drop(ss_gl_state_t *s, uint32_t kind, uint32_t id);

/* Puts every record of the ledger into the ring r with ss_gl_ring_put, in the order the keys were first put. It stops at the first failure and returns its code; it returns SS_GL_RING_OK when all records were put. */
int ss_gl_state_replay(const ss_gl_state_t *s, ss_gl_ring_t *r);
