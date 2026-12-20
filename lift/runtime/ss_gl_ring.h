/* The GL command ring: a single-producer, single-consumer ring of variable-length records in memory that the caller supplies (see ss_gl_ring.c). Nothing is dropped: a put waits for room, and a record that cannot be
 * written is refused with a code, never cut short. Plain C11 (<stdatomic.h>), no host clock, no thread, no file.
 *
 * The header is the interface to JavaScript (the reader that #2516 adds reads the same layout). All fields are little-endian and naturally aligned; the record data follows the header.
 *
 *   offset  size  field
 *        0     4  version    SS_GL_RING_VERSION (1)
 *        4     4  capacity   bytes of record data, a multiple of 4
 *        8     4  closed     1 once the consumer has closed the ring, else 0 (written by the consumer)
 *       12     4  reserved   0
 *       16     8  write      bytes written so far, a monotonic count (written by the producer)
 *       24     8  read       bytes read so far, a monotonic count (written by the consumer)
 *       32        data       capacity bytes; the byte at position p is at data[p % capacity]
 *
 * A position is a byte count from the start of the ring and never wraps back; the free room is capacity - (write - read).
 *
 * A record is a uint32 length n followed by n bytes of body. It occupies a slot of 4 + n bytes rounded up to a multiple of 4, and it is never split. When it does not fit between the write position and the end of data,
 * the producer first writes the wrap mark SS_GL_RING_WRAP (0xFFFFFFFF) at that position and then continues at offset 0; the consumer skips the rest of the data when it reads the mark. A record is accepted only when
 * 2 * slot <= capacity: the wrap mark can waste up to slot - 4 bytes in front of a record, so with this bound the room a put waits for is always at most 2 * slot - 4 < capacity and a wait always ends.
 * A larger record would need more room than the ring has at some write positions, so it is refused rather than left waiting. */
#pragma once

#include <stdatomic.h>
#include <stdint.h>

#define SS_GL_RING_VERSION       1u

#define SS_GL_RING_OFF_VERSION   0u
#define SS_GL_RING_OFF_CAPACITY  4u
#define SS_GL_RING_OFF_CLOSED    8u
#define SS_GL_RING_OFF_RESERVED  12u
#define SS_GL_RING_OFF_WRITE     16u
#define SS_GL_RING_OFF_READ      24u
#define SS_GL_RING_DATA_OFFSET   32u   /* bytes from the start of the ring to the first byte of the record data */

#define SS_GL_RING_WRAP          0xFFFFFFFFu   /* the length word that marks the end of the data (a record never has this length) */

/* Results of ss_gl_ring_put. */
#define SS_GL_RING_OK           0
#define SS_GL_RING_CLOSED       (-1)   /* the consumer has closed the ring; a put that waits returns this at once, and so does a new put */
#define SS_GL_RING_TOO_LARGE    (-2)   /* put: 2 * slot > capacity, nothing is written; take: the record is longer than buf_cap, nothing is taken */

typedef struct {
    uint32_t version;          /* offset 0 */
    uint32_t capacity;         /* offset 4 */
    _Atomic uint32_t closed;   /* offset 8 */
    uint32_t reserved;         /* offset 12 */
    _Atomic uint64_t write;    /* offset 16 */
    _Atomic uint64_t read;     /* offset 24 */
    unsigned char data[];      /* offset 32 */
} ss_gl_ring_t;

/* Makes an empty ring in mem, which must hold SS_GL_RING_DATA_OFFSET + capacity bytes. Returns NULL when mem is NULL or not 8-byte aligned, or when capacity is not a nonzero multiple of 4. */
ss_gl_ring_t *ss_gl_ring_init(void *mem, uint32_t capacity);

/* The producer appends one record of len bytes (len may be 0). When there is no room it waits until the consumer frees some, and never drops the record. Returns SS_GL_RING_OK, SS_GL_RING_CLOSED or SS_GL_RING_TOO_LARGE.
 * Call it from a thread other than the consumer's: on a full ring it waits for a take, so a put made by the thread that takes records never returns. */
int ss_gl_ring_put(ss_gl_ring_t *r, const void *rec, uint32_t len);

/* The consumer takes the next record into buf (buf_cap bytes) and returns 1, with its length in *len. It returns 0 at once when the ring is empty (*len is not set). It returns SS_GL_RING_TOO_LARGE, taking nothing, when the record is longer than buf_cap. */
int ss_gl_ring_take(ss_gl_ring_t *r, void *buf, uint32_t buf_cap, uint32_t *len);

/* The consumer closes the ring: from then on put returns SS_GL_RING_CLOSED, and a put that waits stops waiting and returns it. */
void ss_gl_ring_close(ss_gl_ring_t *r);
