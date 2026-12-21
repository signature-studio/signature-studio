/* The GL state ledger (see ss_gl_state.h). Standard C11 only. */
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "ss_gl_state.h"

static uint32_t find_key(const ss_gl_state_t *s, uint32_t kind, uint32_t id)
{
    uint32_t i;

    for (i = 0; i < s->n_keys; i++) {
        if (s->keys[i].kind == kind && s->keys[i].id == id) break;
    }
    return i;
}

/* Gives key i a record of len bytes in place of its old one and moves the records after it, so that they stay packed. The caller has checked that the new total fits. */
static void resize_record(ss_gl_state_t *s, uint32_t i, uint32_t len)
{
    unsigned char *data = (unsigned char *)(s->keys + s->max_keys);
    const uint32_t old_end = s->keys[i].off + s->keys[i].len;
    const uint32_t new_end = s->keys[i].off + len;
    uint32_t k;

    if (new_end != old_end) memmove(data + new_end, data + old_end, s->used - old_end);
    for (k = i + 1; k < s->n_keys; k++) s->keys[k].off = new_end + (s->keys[k].off - old_end);
    s->used = new_end + (s->used - old_end);
    s->keys[i].len = len;
}

ss_gl_state_t *ss_gl_state_init(void *mem, uint32_t mem_bytes, uint32_t max_keys)
{
    ss_gl_state_t *s = mem;
    const uint64_t head = offsetof(ss_gl_state_t, keys) + (uint64_t)max_keys * sizeof(ss_gl_state_key_t);

    if (!mem || (uintptr_t)mem % 8u || max_keys == 0 || head >= mem_bytes) return NULL;
    s->max_keys = max_keys;
    s->n_keys = 0;
    s->cap = (uint32_t)(mem_bytes - head);
    s->used = 0;
    return s;
}

int ss_gl_state_put(ss_gl_state_t *s, uint32_t kind, uint32_t id, const void *rec, uint32_t len)
{
    const uint32_t i = find_key(s, kind, id);
    const uint32_t old = i < s->n_keys ? s->keys[i].len : 0;
    unsigned char *data = (unsigned char *)(s->keys + s->max_keys);

    if (len > s->cap) return SS_GL_STATE_TOO_LARGE;
    if (i == s->n_keys && s->n_keys == s->max_keys) return SS_GL_STATE_FULL;
    if ((uint64_t)s->used - old + len > s->cap) return SS_GL_STATE_FULL;
    if (i == s->n_keys) {
        s->keys[i].kind = kind;
        s->keys[i].id = id;
        s->keys[i].off = s->used;
        s->keys[i].len = 0;
        s->n_keys++;
    }
    resize_record(s, i, len);
    if (len) memcpy(data + s->keys[i].off, rec, len);
    return SS_GL_STATE_OK;
}

void ss_gl_state_drop(ss_gl_state_t *s, uint32_t kind, uint32_t id)
{
    const uint32_t i = find_key(s, kind, id);
    uint32_t k;

    if (i == s->n_keys) return;
    resize_record(s, i, 0);
    for (k = i + 1; k < s->n_keys; k++) s->keys[k - 1] = s->keys[k];
    s->n_keys--;
}

int ss_gl_state_replay(const ss_gl_state_t *s, ss_gl_ring_t *r)
{
    const unsigned char *data = (const unsigned char *)(s->keys + s->max_keys);
    uint32_t i;

    for (i = 0; i < s->n_keys; i++) {
        const int rc = ss_gl_ring_put(r, data + s->keys[i].off, s->keys[i].len);

        if (rc != SS_GL_RING_OK) return rc;
    }
    return SS_GL_RING_OK;
}
