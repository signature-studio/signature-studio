/* The GL command ring (see ss_gl_ring.h). Standard C11 only. */
#include <stddef.h>
#include <stdatomic.h>
#include <stdint.h>
#include <string.h>

#include "ss_gl_ring.h"

_Static_assert(offsetof(ss_gl_ring_t, version) == SS_GL_RING_OFF_VERSION, "ss_gl_ring: version offset");
_Static_assert(offsetof(ss_gl_ring_t, capacity) == SS_GL_RING_OFF_CAPACITY, "ss_gl_ring: capacity offset");
_Static_assert(offsetof(ss_gl_ring_t, closed) == SS_GL_RING_OFF_CLOSED, "ss_gl_ring: closed offset");
_Static_assert(offsetof(ss_gl_ring_t, reserved) == SS_GL_RING_OFF_RESERVED, "ss_gl_ring: reserved offset");
_Static_assert(offsetof(ss_gl_ring_t, write) == SS_GL_RING_OFF_WRITE, "ss_gl_ring: write offset");
_Static_assert(offsetof(ss_gl_ring_t, read) == SS_GL_RING_OFF_READ, "ss_gl_ring: read offset");
_Static_assert(offsetof(ss_gl_ring_t, data) == SS_GL_RING_DATA_OFFSET, "ss_gl_ring: data offset");

static void put_u32(unsigned char *p, uint32_t v)
{
    p[0] = (unsigned char)v;
    p[1] = (unsigned char)(v >> 8);
    p[2] = (unsigned char)(v >> 16);
    p[3] = (unsigned char)(v >> 24);
}

static uint32_t get_u32(const unsigned char *p)
{
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

ss_gl_ring_t *ss_gl_ring_init(void *mem, uint32_t capacity)
{
    ss_gl_ring_t *r = mem;

    if (!mem || (uintptr_t)mem % 8u || capacity == 0 || capacity % 4u) return NULL;
    r->version = SS_GL_RING_VERSION;
    r->capacity = capacity;
    r->reserved = 0;
    atomic_store_explicit(&r->closed, 0u, memory_order_relaxed);
    atomic_store_explicit(&r->write, 0u, memory_order_relaxed);
    atomic_store_explicit(&r->read, 0u, memory_order_relaxed);
    return r;
}

void ss_gl_ring_close(ss_gl_ring_t *r)
{
    atomic_store_explicit(&r->closed, 1u, memory_order_release);
}

int ss_gl_ring_put(ss_gl_ring_t *r, const void *rec, uint32_t len)
{
    const uint32_t cap = r->capacity;
    const uint64_t padded = 4u + (((uint64_t)len + 3u) & ~(uint64_t)3u);
    uint64_t w, rd;
    uint32_t off, rem, slot;

    if (2u * padded > cap) return SS_GL_RING_TOO_LARGE;
    slot = (uint32_t)padded;
    w = atomic_load_explicit(&r->write, memory_order_relaxed);
    for (;;) {
        uint64_t need;

        if (atomic_load_explicit(&r->closed, memory_order_acquire)) return SS_GL_RING_CLOSED;
        rd = atomic_load_explicit(&r->read, memory_order_acquire);
        off = (uint32_t)(w % cap);
        rem = cap - off;
        need = slot <= rem ? slot : (uint64_t)rem + slot;
        if (w - rd + need <= cap) break;
        /* The wait is a busy wait: C11 has no portable yield. This loop is the one place to change for a blocking wait. */
    }
    if (slot > rem) {
        put_u32(r->data + off, SS_GL_RING_WRAP);
        w += rem;
        off = 0;
    }
    put_u32(r->data + off, len);
    if (len) memcpy(r->data + off + 4u, rec, len);
    atomic_store_explicit(&r->write, w + slot, memory_order_release);
    return SS_GL_RING_OK;
}

int ss_gl_ring_take(ss_gl_ring_t *r, void *buf, uint32_t buf_cap, uint32_t *len)
{
    const uint32_t cap = r->capacity;
    uint64_t rd = atomic_load_explicit(&r->read, memory_order_relaxed);
    const uint64_t w = atomic_load_explicit(&r->write, memory_order_acquire);

    for (;;) {
        uint32_t off, n;

        if (rd == w) return 0;
        off = (uint32_t)(rd % cap);
        n = get_u32(r->data + off);
        if (n == SS_GL_RING_WRAP) {
            rd += cap - off;
            atomic_store_explicit(&r->read, rd, memory_order_release);
            continue;
        }
        if (n > buf_cap) return SS_GL_RING_TOO_LARGE;
        if (n) memcpy(buf, r->data + off + 4u, n);
        *len = n;
        atomic_store_explicit(&r->read, rd + 4u + ((n + 3u) & ~3u), memory_order_release);
        return 1;
    }
}
