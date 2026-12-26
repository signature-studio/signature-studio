/* The guest's structured exception handling: kernel32!RaiseException and ntdll!RtlUnwindEx for lifted code (docs/decisions/0132-seh-s1.md, PROVISIONAL).
 * See ss_seh.h for the overview. The Microsoft pages that this file follows are saved in docs/investigations/seh2/learn/ (x64 exception handling, RaiseException,
 * RtlUnwindEx, EXCEPTION_RECORD, CONTEXT, RUNTIME_FUNCTION); what they leave open is a numbered S- choice in the decision, marked "S-seh-..." below. */
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_sse.h"
#include "ss_dispatch.h"
#include "ss_callback.h"
#include "ss_env.h"
#include "ss_modules.h"
#include "ss_mxcsr.h"
#include "ss_x87ctl.h"
#include "ss_realmod.h"
#include "ss_thread.h"
#include "ss_seh.h"

size_t trace_depth(void) __attribute__((weak));
void trace_set_depth(size_t d) __attribute__((weak));
int ss_callback_unwind_frame(uint64_t call_sp, uint64_t *outer_sp, uint64_t keep_g[8], unsigned char keep_x[160]) __attribute__((weak));
void ss_callback_unwind_to(unsigned new_depth) __attribute__((weak));

void *ss_xmm_native_ptr(void) { return &X[0]; }

/* ---- constants (winnt.h values; the pages name them without numbers except where noted in the decision: S-seh-flag-values) ---- */
#define EXC_NONCONTINUABLE 0x01u
#define EXC_UNWINDING      0x02u
#define EXC_EXIT_UNWIND    0x04u
#define EXC_TARGET_UNWIND  0x20u
#define EXC_MAXIMUM_PARAMETERS 15u
#define UNW_EHANDLER 1u
#define UNW_UHANDLER 2u
#define UNW_CHAININFO 4u
#define REC_SIZE 0x98u    /* EXCEPTION_RECORD on x64: 4+4+8+8+4(+4)+15*8 */
#define CTX_SIZE 0x4D0u   /* CONTEXT on x64 */
#define DC_SIZE  0x50u    /* DISPATCHER_CONTEXT as the guest handler reads it: ControlPc .. ScopeIndex */
#define FRAME_LIMIT 100000u

typedef struct {
    uint64_t g[16];
    uint64_t rip;
    ss_xmm x[16];
} uctx;

typedef struct {
    uint64_t control_pc, image_base, rf_va, func, establisher, entry_sp, handler_va, data_va;
    uint32_t flags;
    int has_rf;
} frame_t;

struct ss_seh_disp {
    uctx raise;            /* the context of the caller of RaiseException (S-seh-raise-context) */
    uint64_t rec;          /* guest address of the EXCEPTION_RECORD */
    unsigned thread;
    int pass;              /* 1 = searching, 2 = unwinding */
    uint32_t code, flags, nargs;
    uint64_t ret_addr;
    unsigned frames1, calls2;
};

static unsigned stat_frames, stat_calls2;

unsigned ss_seh_stat_frames(void) { return stat_frames; }
unsigned ss_seh_stat_unwind_calls(void) { return stat_calls2; }

static uint8_t ld8(uint64_t a) { return (uint8_t)ss_ld(a, 1); }
static uint16_t ld16(uint64_t a) { return (uint16_t)ss_ld(a, 2); }
static uint32_t ld32(uint64_t a) { return (uint32_t)ss_ld(a, 4); }
static uint64_t ld64(uint64_t a) { return ss_ld(a, 8); }

/* ---- the images (their headers are read from memory: the harness maps every image at its base) ---- */
typedef struct {
    uint64_t base, size, pdata;
    uint32_t npdata;
} img_t;
/* the exe and every mapped image (the real modules of ss_realmod.c, RM_MAX 1024, and the xmod plugin images): the table grows with the images, so that no
 * image is ever out of reach of the unwinder (#1537: a fixed table of 12 dropped the 13th image without a word; a fixed bound of 513 stopped the run) */
/* The count and the entries are one block, so a reader on another worker thread that took the block (acquire) sees a count that belongs to it and never reads
 * past the entries of its block. A grown block is published after its entry is written; the old block is not freed, so a reader that still holds it stays valid. */
typedef struct {
    size_t n, cap;
    img_t v[];
} img_tab;
static img_tab *imgs;

static int read_img(uint64_t base, img_t *im)
{
    uint64_t pe, opt;
    uint32_t prva, psz;

    if (ld16(base) != 0x5a4d) return 0;
    pe = base + ld32(base + 0x3c);
    if (ld32(pe) != 0x4550) return 0;
    opt = pe + 24;
    if (ld16(opt) != 0x20b) return 0;
    im->base = base;
    im->size = ld32(opt + 56);
    prva = ld32(opt + 112 + 3 * 8);
    psz = ld32(opt + 112 + 3 * 8 + 4);
    im->pdata = prva ? base + prva : 0;
    im->npdata = psz / 12u;
    return 1;
}

static img_tab *img_tab_new(size_t cap, const img_tab *from)
{
    img_tab *g = malloc(sizeof *g + cap * sizeof g->v[0]);

    if (g == NULL) ss_stop("RaiseException", "the image table of the unwinder cannot grow (out of memory)");
    g->n = from ? from->n : 0;
    g->cap = cap;
    if (g->n) memcpy(g->v, from->v, g->n * sizeof g->v[0]);
    return g;
}

/* The table doubles when it is full; it never drops an image (the unwinder would then miss the frames of that image). */
static void add_img(const img_t *im)
{
    img_tab *t = imgs;

    if (t == NULL || t->n >= t->cap) t = img_tab_new(t ? 2u * t->cap : 1024u, t);
    t->v[t->n] = *im;
    __atomic_store_n(&t->n, t->n + 1, __ATOMIC_RELEASE);
    __atomic_store_n(&imgs, t, __ATOMIC_RELEASE);
}

/* Empties the table in its block (the blocks of earlier fills stay valid for a reader that holds them). */
static void images_reset(void)
{
    if (imgs == NULL) {
        __atomic_store_n(&imgs, img_tab_new(1024u, NULL), __ATOMIC_RELEASE);
        return;
    }
    __atomic_store_n(&imgs->n, 0, __ATOMIC_RELEASE);
}

static void load_images(void)
{
    img_t im;

    images_reset();
    if (read_img(SS_EXE_HANDLE, &im)) add_img(&im);
    if (ss_realmod_total && ss_realmod_base_of && ss_realmod_image_mapped) {
        uint64_t n = ss_realmod_total(), k;

        for (k = 0; k < n; k++) {
            uint64_t b;

            if (!ss_realmod_image_mapped((int)k)) continue;
            b = ss_realmod_base_of((int)k);
            if (b && read_img(b, &im)) add_img(&im);
        }
    }
}

/* For tests that map an image of their own: replaces the list (bases of mapped PE images). */
static int images_from_test;
void ss_seh_set_images(const uint64_t *bases, unsigned n);
void ss_seh_set_images(const uint64_t *bases, unsigned n)
{
    unsigned i;
    img_t im;

    images_from_test = 1;
    images_reset();
    for (i = 0; i < n; i++)
        if (read_img(bases[i], &im)) add_img(&im);
}

static const img_t *find_img(uint64_t pc)
{
    img_tab *t = __atomic_load_n(&imgs, __ATOMIC_ACQUIRE);
    size_t i, n = t ? __atomic_load_n(&t->n, __ATOMIC_ACQUIRE) : 0;

    for (i = 0; i < n; i++)
        if (pc >= t->v[i].base && pc - t->v[i].base < t->v[i].size) return &t->v[i];
    return NULL;
}

static const img_t *img_of(uint64_t pc)
{
    const img_t *im;

    if (__atomic_load_n(&imgs, __ATOMIC_ACQUIRE) == NULL) load_images();
    im = find_img(pc);
    /* a real module the guest loaded after the list was read is not in it yet: the list is read again (#1537) */
    if (!im && !images_from_test) {
        load_images();
        im = find_img(pc);
    }
    return im;
}

/* The RUNTIME_FUNCTION that holds the RVA (binary search of the sorted table), or 0. */
static uint64_t find_rf(const img_t *im, uint32_t rva)
{
    uint32_t lo = 0, hi = im->npdata;

    while (lo < hi) {
        uint32_t mid = lo + (hi - lo) / 2;
        uint64_t e = im->pdata + 12ull * mid;
        uint32_t b = ld32(e), en = ld32(e + 4);

        if (rva < b) hi = mid;
        else if (rva >= en) lo = mid + 1;
        else return e;
    }
    return 0;
}

/* ---- the record of a search (#1410): what a stop by name says about the frames searched, so that the next stop shows where the search ended ---- */
#define TRAIL_HEAD 12u      /* the first frames searched */
#define TRAIL_TAIL 3u       /* the last frames searched: the end of the chain, where the return address was 0 or the stop came */
typedef struct {
    uint64_t pc;            /* ControlPc of the frame */
    uint64_t sp;            /* the stack slot that held the frame's return address, the next ControlPc (entry_sp) */
    int has_rf;             /* the frame has a RUNTIME_FUNCTION (a leaf has none) */
    uint32_t flags;         /* UNWIND_INFO flags of the frame (1 = UNW_EHANDLER, 2 = UNW_UHANDLER) */
} trail_ent;
static trail_ent trail_head[TRAIL_HEAD], trail_tail[TRAIL_TAIL];
static unsigned trail_n;    /* frames searched by the current search */
static uint64_t trail_args; /* the ExceptionInformation of the exception being dispatched, and its count */
static unsigned trail_nargs;

static void trail_reset(uint64_t args, unsigned nargs)
{
    trail_n = 0;
    trail_args = args;
    trail_nargs = nargs;
}

static void trail_add(const frame_t *f)
{
    trail_ent e;

    e.pc = f->control_pc;
    e.sp = f->entry_sp;
    e.has_rf = f->has_rf;
    e.flags = f->flags;
    if (trail_n < TRAIL_HEAD) trail_head[trail_n] = e;
    trail_tail[trail_n % TRAIL_TAIL] = e;
    trail_n++;
}

/* snprintf that appends to b (of `used` bytes) and never writes past cap; returns the new length. */
static size_t rec_put(char *b, size_t cap, size_t used, const char *fmt, ...)
{
    va_list ap;
    int k;

    if (used + 1 >= cap) return used;
    va_start(ap, fmt);
    k = vsnprintf(b + used, cap - used, fmt, ap);
    va_end(ap);
    if (k < 0) return used;
    return used + (size_t)k < cap ? used + (size_t)k : cap - 1;
}

/* The probe of an address outside the images (a Delphi object is a heap block): ss_thread_wasm.c defines it in a wasm build (the address lies inside the linear memory); a build
 * without it reads no object, so the record names the stop and leaves the object out. */
int ss_guest_readable(uint64_t a) __attribute__((weak));

/* Whether the 8 bytes at a guest address can be read without a fault: an address in a mapped image is read directly, any other only when the probe says so. */
static int readable8(uint64_t a)
{
    if (a < 0x10000u) return 0;
    if (img_of(a)) return 1;
    if (ss_guest_readable == NULL) return 0;
    return ss_guest_readable(a) != 0;
}

/* The class of the object at obj and its ancestors, "EOleSysError < EOleError < Exception < TObject" (Delphi: the VMT is the object's first word; its ClassName is the ShortString
 * at VMT - 0x88, its parent the VMT whose address is the pointer at VMT - 0x78; the test of seh_rt.rs has the same layout). Four names at most. Read only when the object is
 * readable (readable8), and each VMT, name and parent pointer lies in an image. Returns 1 when the first name was read. */
static int class_of(uint64_t obj, char *dst, size_t dn)
{
    uint64_t vmt, np, pp;
    unsigned lev, used = 0, len, k;

    dst[0] = 0;
    if (obj == 0 || !readable8(obj)) return 0;
    vmt = ld64(obj);
    for (lev = 0; lev < 4 && vmt != 0 && img_of(vmt) && img_of(vmt - 0x88); lev++) {
        np = ld64(vmt - 0x88);
        if (!img_of(np)) break;
        len = ld8(np);
        if (len == 0 || !img_of(np + len)) break;
        if (lev > 0 && used + 3 < dn) used += (unsigned)snprintf(dst + used, dn - used, " < ");
        for (k = 0; k < len && used + 1 < dn; k++) {
            uint8_t c = ld8(np + 1 + k);

            dst[used++] = (c >= 0x20 && c < 0x7f) ? (char)c : '?';
        }
        dst[used] = 0;
        pp = ld64(vmt - 0x78);
        vmt = (pp != 0 && img_of(pp)) ? ld64(pp) : 0;
    }
    return used > 0;
}

static size_t trail_put(char *b, size_t cap, size_t used, const trail_ent *e, int sep)
{
    if (e->has_rf) return rec_put(b, cap, used, "%s%llx:r%x", sep ? " " : "", (unsigned long long)e->pc, (unsigned)e->flags);
    return rec_put(b, cap, used, "%s%llx:-", sep ? " " : "", (unsigned long long)e->pc);
}

/* The StackBase of the running guest thread (NT_TIB.StackBase at TEB + 8, ss_callback.c reads the same TEB; 0 when no TEB is linked). A return address 0 read far below the base
 * is in the middle of the stack (a bad unwind); one at the top of the stack is the root of the thread. */
extern uint8_t ss_teb[] __attribute__((weak));
static uint64_t guest_stack_base(void)
{
    const uint8_t *cur = ss_teb_cur, *teb;
    uint64_t base = 0;

    teb = cur ? cur : ss_teb;
    if (teb) memcpy(&base, teb + 0x8, sizeof base);
    return base;
}

static void guest_stack_bounds(uint64_t cur_sp, uint64_t entry_sp, uint64_t *lo_out, uint64_t *hi_out)
{
    const uint8_t *cur = NULL, *teb;
    uint64_t base = 0, limit = 0;

    if (&ss_teb_cur != NULL) cur = ss_teb_cur;
    teb = cur ? cur : ss_teb;
    if (teb) {
        memcpy(&base, teb + 0x8, sizeof base);
        memcpy(&limit, teb + 0x10, sizeof limit);
    }
    *lo_out = (limit != 0 && limit <= cur_sp) ? limit : cur_sp;
    *hi_out = (base > entry_sp + 8u) ? base : (entry_sp + 8u);
}

static int stack_readable(uint64_t a, uint64_t n, uint64_t stk_lo, uint64_t stk_hi)
{
    if (a < 0x10000u || a + n < a) return 0;
    if (a < stk_lo || a + n > stk_hi) return 0;
    if (ss_guest_readable != NULL) {
        if (!ss_guest_readable(a)) return 0;
        if (n > 8u && !ss_guest_readable(a + n - 8u)) return 0;
    }
    return 1;
}

/* Appends the record of the search to b (its text is used bytes long). The stop line keeps 400 bytes (engine.exit.stop.lastEngine), so the order is the order of what matters:
 * where the search ended (`ended`: the return address 0 after the last frame, read from the slot of that frame), the last frames (the chain's end, the root of the stack), the
 * classes of the first two arguments (the object of a Delphi exception is the second), and the first frames (TRAIL_HEAD). A frame is ControlPc:r<UNWIND flags> or ControlPc:- (no RUNTIME_FUNCTION). */
static size_t record_append(char *b, size_t cap, size_t used, int ended)
{
    unsigned i, head = trail_n < TRAIL_HEAD ? trail_n : TRAIL_HEAD, k0;

    if (ended && trail_n > 0) {
        uint64_t slot = trail_tail[(trail_n - 1) % TRAIL_TAIL].sp, base = guest_stack_base();

        if (base > slot) used = rec_put(b, cap, used, "; ended at return address 0 (read at %#llx, %llu bytes below the stack base) after frame %u", (unsigned long long)slot, (unsigned long long)(base - slot), trail_n);
        else used = rec_put(b, cap, used, "; ended at return address 0 (read at %#llx) after frame %u", (unsigned long long)slot, trail_n);
    }
    if (trail_n > TRAIL_HEAD) {
        k0 = trail_n - TRAIL_TAIL > TRAIL_HEAD ? trail_n - TRAIL_TAIL : TRAIL_HEAD;
        used = rec_put(b, cap, used, "; last frames %u-%u [", k0 + 1, trail_n);
        for (i = k0; i < trail_n; i++) used = trail_put(b, cap, used, &trail_tail[i % TRAIL_TAIL], i > k0);
        used = rec_put(b, cap, used, "]");
    }
    for (i = 0; i < 2 && i < trail_nargs && trail_args != 0; i++) {
        char cls[120];

        if (class_of(ld64(trail_args + 8ull * i), cls, sizeof cls)) used = rec_put(b, cap, used, "; arg%u class %s", i, cls);
    }
    if (head > 0) {
        used = rec_put(b, cap, used, "; first frames 1-%u [", head);
        for (i = 0; i < head; i++) used = trail_put(b, cap, used, &trail_head[i], i > 0);
        used = rec_put(b, cap, used, "]");
    }
    return used;
}

/* The message of an Exception object: its FMessage, a UnicodeString at +8 (the characters at the pointer, their count at the pointer - 4). ASCII only; the other characters are '?'.
 * Returns 1 when it was read, 0 when the object, the string or one of its characters is not readable. */
static int msg_of(uint64_t obj, char *dst, size_t dn)
{
    uint64_t p;
    uint32_t n, k;
    size_t used = 0;

    dst[0] = 0;
    if (obj == 0 || !readable8(obj + 8)) return 0;
    p = ld64(obj + 8);
    if (p == 0 || !readable8(p - 8)) return 0;
    n = ld32(p - 4);
    if (n > 4096u) return 0;
    for (k = 0; k < n && used + 1 < dn; k++) {
        uint16_t c;

        if (!readable8(p + 2ull * k)) return 0;
        c = ld16(p + 2ull * k);
        dst[used++] = (c >= 0x20 && c < 0x7f) ? (char)c : '?';
    }
    dst[used] = 0;
    return 1;
}

/* The last exception that a landing took (ss_seh_unwind_ex, at the landing; the stop of a search that no frame takes names it first). The exception that a landing's except body
 * raises again is the one the search cannot take, and the landed one is where it came from. It is the last landing, not the first: a landing that came earlier, with no stop after it,
 * is not known to be the cause, so the count of the landings says how many there were. */
#define LANDED_TRAIL 4u
static struct {
    unsigned count;                 /* the landings so far (0: none) */
    uint32_t code, flags;
    uint64_t land_ip;
    unsigned frames;                /* the frames of its unwind (pass 2), from the raise to the landing */
    trail_ent trail[LANDED_TRAIL];  /* the first of them */
    int has_cls, has_msg;
    char cls[120], msg[96];         /* the class of argument 1 (class_of) and the message of the Exception (msg_of) */
} landed;

static void landed_record(uint32_t code, uint32_t flags, uint64_t land_ip)
{
    uint64_t obj = (code != 0xC0000005u && trail_nargs >= 2 && trail_args != 0) ? ld64(trail_args + 8) : 0;
    unsigned i;

    landed.count++;
    landed.code = code;
    landed.flags = flags;
    landed.land_ip = land_ip;
    landed.frames = trail_n;
    for (i = 0; i < LANDED_TRAIL && i < trail_n && i < TRAIL_HEAD; i++) landed.trail[i] = trail_head[i];
    landed.has_cls = obj != 0 && class_of(obj, landed.cls, sizeof landed.cls);
    landed.has_msg = obj != 0 && msg_of(obj, landed.msg, sizeof landed.msg);
}

/* Appends the landed exception to b (used bytes long). It comes before the frames of the stop, which are the long part of the line (400 bytes are kept). */
static size_t landed_append(char *b, size_t cap, size_t used)
{
    unsigned i;

    if (landed.count == 0) return used;
    used = rec_put(b, cap, used, "; last landed exception (landing %u): code %#x, flags %#x", landed.count, (unsigned)landed.code, (unsigned)landed.flags);
    if (landed.has_cls) used = rec_put(b, cap, used, ", arg1 class %s", landed.cls);
    if (landed.has_msg) used = rec_put(b, cap, used, ", message \"%s\"", landed.msg);
    else used = rec_put(b, cap, used, ", message unreadable");
    used = rec_put(b, cap, used, ", landing at %#llx after %u frame(s) [", (unsigned long long)landed.land_ip, landed.frames);
    for (i = 0; i < landed.frames && i < LANDED_TRAIL; i++) used = trail_put(b, cap, used, &landed.trail[i], i > 0);
    return rec_put(b, cap, used, "%s]", landed.frames > LANDED_TRAIL ? " ..." : "");
}

/* ---- the virtual unwind of one frame (Learn: x64 exception handling, "Unwind procedure" and "UNWIND_CODE") ---- */
static uint32_t ia2_last_code;      /* decision 0191 (diagnostics only): the code and the argument pointer of the RaiseException being dispatched, to name a delay-load failure in the stop below */
static uint64_t ia2_last_args;
static void delay_names(uint64_t args, char *dll, size_t dn, char *proc, size_t pn);
static void stop_at(const char *api, const char *what, uint64_t pc)
{
    char why[640];
    size_t used;

    snprintf(why, sizeof why, "%s (ControlPc %#llx)", what, (unsigned long long)pc);
    used = strlen(why);
    if ((ia2_last_code == 0xC06D007Fu || ia2_last_code == 0xC06D007Eu) && ia2_last_args != 0) {
        char dll[64], proc[96];
        delay_names(ia2_last_args, dll, sizeof dll, proc, sizeof proc);
        used = rec_put(why, sizeof why, used, " [delay-load failure %#x: dll %.60s proc %.90s]", (unsigned)ia2_last_code, dll, proc);
    }
    record_append(why, sizeof why, used, 0);
    ss_stop(api, why);
}

/* Unwinds the frame whose context is *c (c->rip = its ControlPc) into its caller's context and describes the frame. `want` is UNW_EHANDLER or UNW_UHANDLER.
 * When `stop_on_err` is 0 (non-fatal stack probing for hardware access violations), returns 0 on any invalid address/unwind record instead of stopping. */
static int unwind_one_ex(uctx *c, frame_t *f, uint32_t want, const char *api, int stop_on_err, uint64_t stk_lo, uint64_t stk_hi)
{
    uint64_t pc = c->rip, rsp = c->g[4], rfa, ui, tail;
    const img_t *im;
    uint32_t begin, off;
    int first = 1;
    unsigned guard = 0;
    unsigned regf = 0;
    uint64_t foff = 0;

    memset(f, 0, sizeof *f);
    f->control_pc = pc;
    im = img_of(pc);
    if (!im) {
        if (pc == SS_CB_RETURN_ADDRESS) {
            uint64_t outer_sp = 0, keep_g[8];
            unsigned char keep_x[10 * 16];
            if (ss_callback_unwind_frame && ss_callback_unwind_frame(rsp, &outer_sp, keep_g, keep_x) && outer_sp != 0) {
                if (!stop_on_err && !stack_readable(outer_sp, 8u, stk_lo, stk_hi)) return 0;
                uint64_t outer_rip = ld64(outer_sp);
                if (outer_rip != 0 && (outer_rip == SS_CB_RETURN_ADDRESS || img_of(outer_rip) != NULL)) {
                    static const unsigned nv[8] = { 3, 5, 6, 7, 12, 13, 14, 15 };
                    unsigned k;
                    for (k = 0; k < 8; k++) c->g[nv[k]] = keep_g[k];
                    for (k = 0; k < 10; k++) memcpy(&c->x[6 + k], keep_x + 16u * k, 16);
                    f->establisher = outer_sp;
                    f->entry_sp = outer_sp;
                    c->rip = outer_rip;
                    c->g[4] = outer_sp + 8;
                    return 1;
                }
            }
            if (!stop_on_err) return 0;
            stop_at(api, "the exception reaches the return address of a function that the runtime called (ss_call_guest, a host callback): an exception that crosses a host callback is not modelled (decision 0132)", pc);
        }
        if (!stop_on_err) return 0;
        stop_at(api, "ControlPc is in no mapped image, so no unwind data exists for it", pc);
    }
    f->image_base = im->base;
    rfa = find_rf(im, (uint32_t)(pc - im->base));
    if (!rfa) {
        /* Learn: "If the search doesn't find a function table entry, the code is assumed to be part of a leaf function, and RSP directly addresses the return pointer." */
        if (!stop_on_err && !stack_readable(rsp, 8u, stk_lo, stk_hi)) return 0;
        f->establisher = rsp;
        f->entry_sp = rsp;
        c->rip = ld64(rsp);
        c->g[4] = rsp + 8;
        return 1;
    }
    f->has_rf = 1;
    f->rf_va = rfa;
    begin = ld32(rfa);
    f->func = im->base + begin;
    off = (uint32_t)(pc - im->base) - begin;
    ui = im->base + (ld32(rfa + 8) & ~1u);
    for (;;) {
        uint8_t b0, prolog, ncodes, fr;
        uint32_t fl;
        uint64_t codes, base_save;
        unsigned i;

        if (!stop_on_err && (ui < im->base || ui + 4u > im->base + im->size)) return 0;
        b0 = ld8(ui);
        prolog = ld8(ui + 1);
        ncodes = ld8(ui + 2);
        fr = ld8(ui + 3);
        fl = (uint32_t)(b0 >> 3);
        codes = ui + 4;
        if ((b0 & 7) != 1) {
            if (!stop_on_err) return 0;
            stop_at(api, "unwind info version is not 1 (the EPILOG codes of version 2 are not modelled)", pc);
        }
        if (!stop_on_err && codes + 2ull * ((ncodes + 1u) & ~1u) > im->base + im->size) return 0;
        if (first) {
            regf = fr & 15u;
            foff = 16ull * (fr >> 4);
            if (off <= prolog) {
                if (!stop_on_err) return 0;
                stop_at(api, "ControlPc is in the prolog of its function (a return address inside a prolog: not modelled)", pc);
            }
            f->flags = fl;
            f->establisher = regf ? c->g[regf] - foff : rsp;
        }
        for (i = 0; i < ncodes; i++) {
            uint16_t slot = ld16(codes + 2ull * i);
            unsigned op = (slot >> 8) & 15u, info = slot >> 12;
            uint64_t v;

            base_save = regf ? c->g[regf] - foff : rsp;
            switch (op) {
            case 0: /* UWOP_PUSH_NONVOL */
                if (!stop_on_err && !stack_readable(rsp, 8u, stk_lo, stk_hi)) return 0;
                c->g[info] = ld64(rsp);
                rsp += 8;
                break;
            case 1: /* UWOP_ALLOC_LARGE */
                if (info == 0) {
                    if (!stop_on_err && i + 1u >= ncodes) return 0;
                    v = 8ull * ld16(codes + 2ull * (i + 1));
                    i += 1;
                } else {
                    if (!stop_on_err && i + 2u >= ncodes) return 0;
                    v = (uint64_t)ld16(codes + 2ull * (i + 1)) | ((uint64_t)ld16(codes + 2ull * (i + 2)) << 16);
                    i += 2;
                }
                rsp += v;
                break;
            case 2: /* UWOP_ALLOC_SMALL */
                rsp += 8ull * info + 8;
                break;
            case 3: /* UWOP_SET_FPREG */
                if (!regf) {
                    if (!stop_on_err) return 0;
                    stop_at(api, "UWOP_SET_FPREG in an unwind info with no frame register", pc);
                }
                rsp = c->g[regf] - foff;
                break;
            case 4: /* UWOP_SAVE_NONVOL */
                if (!stop_on_err && i + 1u >= ncodes) return 0;
                v = 8ull * ld16(codes + 2ull * (i + 1));
                i += 1;
                if (!stop_on_err && !stack_readable(base_save + v, 8u, stk_lo, stk_hi)) return 0;
                c->g[info] = ld64(base_save + v);
                break;
            case 5: /* UWOP_SAVE_NONVOL_FAR */
                if (!stop_on_err && i + 2u >= ncodes) return 0;
                v = (uint64_t)ld16(codes + 2ull * (i + 1)) | ((uint64_t)ld16(codes + 2ull * (i + 2)) << 16);
                i += 2;
                if (!stop_on_err && !stack_readable(base_save + v, 8u, stk_lo, stk_hi)) return 0;
                c->g[info] = ld64(base_save + v);
                break;
            case 8: /* UWOP_SAVE_XMM128 */
                if (!stop_on_err && i + 1u >= ncodes) return 0;
                v = 16ull * ld16(codes + 2ull * (i + 1));
                i += 1;
                if (!stop_on_err && !stack_readable(base_save + v, 16u, stk_lo, stk_hi)) return 0;
                c->x[info] = ss_ldx(base_save + v);
                break;
            case 9: /* UWOP_SAVE_XMM128_FAR */
                if (!stop_on_err && i + 2u >= ncodes) return 0;
                v = (uint64_t)ld16(codes + 2ull * (i + 1)) | ((uint64_t)ld16(codes + 2ull * (i + 2)) << 16);
                i += 2;
                if (!stop_on_err && !stack_readable(base_save + v, 16u, stk_lo, stk_hi)) return 0;
                c->x[info] = ss_ldx(base_save + v);
                break;
            default:
                if (!stop_on_err) return 0;
                stop_at(api, "an unwind code that is not modelled (UWOP_PUSH_MACHFRAME or an EPILOG code)", pc);
            }
        }
        tail = ui + 4 + 2ull * ((ncodes + 1u) & ~1u);
        if (fl & UNW_CHAININFO) {
            if (++guard > 64) {
                if (!stop_on_err) return 0;
                stop_at(api, "unwind info chain longer than 64", pc);
            }
            if (!stop_on_err && tail + 12u > im->base + im->size) return 0;
            ui = im->base + (ld32(tail + 8) & ~1u);
            first = 0;
            continue;
        }
        if (fl & (UNW_EHANDLER | UNW_UHANDLER)) {
            if (first) f->flags = fl;
            f->flags = fl;
            if (fl & want) {
                if (!stop_on_err && tail + 4u > im->base + im->size) return 0;
                f->handler_va = im->base + ld32(tail);
                f->data_va = tail + 4;
            }
        }
        break;
    }
    if (!stop_on_err && !stack_readable(rsp, 8u, stk_lo, stk_hi)) return 0;
    f->entry_sp = rsp;
    c->rip = ld64(rsp);
    if (rsp + 8 <= c->g[4]) {
        if (!stop_on_err) return 0;
        stop_at(api, "the virtual unwind did not move the stack pointer up", pc);
    }
    c->g[4] = rsp + 8;
    return 1;
}

static void unwind_one(uctx *c, frame_t *f, uint32_t want, const char *api)
{
    (void)unwind_one_ex(c, f, want, api, 1, 0, 0);
}

/* ---- the structures the guest handler reads ---- */
static void ctx_to_guest(uint64_t a, const uctx *c)
{
    unsigned i;

    memset((void *)ss_addr(a, CTX_SIZE, 1), 0, CTX_SIZE);
    ss_st(a + 0x30, 4, 0x0010000Bu);              /* S-seh-context-flags: CONTEXT_FULL (AMD64 | CONTROL | INTEGER | FLOATING_POINT) */
    ss_st(a + 0x34, 4, ss_mxcsr);                /* S-seh-context-fp-state */
    ss_st(a + 0x38, 2, 0x33);                     /* S-seh-context-segments: user-mode CS / SS values of x64 Windows */
    ss_st(a + 0x42, 2, 0x2b);
    ss_st(a + 0x44, 4, 0x202);                    /* S-seh-context-eflags */
    for (i = 0; i < 16; i++) ss_st(a + 0x78 + 8ull * i, 8, c->g[i]);
    ss_st(a + 0xf8, 8, c->rip);
    ss_st(a + 0x100, 2, ss_x87.cw);              /* FltSave.ControlWord */
    ss_st(a + 0x118, 4, ss_mxcsr);               /* FltSave.MxCsr */
    for (i = 0; i < 16; i++) {
        const ss_xmm *x = (i >= 6) ? &c->x[i] : &X[i];

        memcpy((void *)ss_addr(a + 0x1a0 + 16ull * i, 16, 1), x, 16);
    }
}

static void make_dc(uint64_t dc, const frame_t *f, uint64_t target_ip, uint64_t ctx)
{
    memset((void *)ss_addr(dc, DC_SIZE, 1), 0, DC_SIZE);
    ss_st(dc + 0x00, 8, f->control_pc);
    ss_st(dc + 0x08, 8, f->image_base);
    ss_st(dc + 0x10, 8, f->rf_va);
    ss_st(dc + 0x18, 8, f->establisher);
    ss_st(dc + 0x20, 8, target_ip);
    ss_st(dc + 0x28, 8, ctx);
    ss_st(dc + 0x30, 8, f->handler_va);
    ss_st(dc + 0x38, 8, f->data_va);
    ss_st(dc + 0x40, 8, 0);                       /* S-seh-history-table: NULL */
    ss_st(dc + 0x48, 4, 0);                       /* ScopeIndex */
}

static unsigned cur_thread(void) { return ss_thread_current ? ss_thread_current() : 0; }

/* ---- registrations (the wrapper of fe-lift's output) ---- */
void ss_seh_enter(ss_seh_reg *r, uint64_t func)
{
    r->prev = ss_seh_top;
    r->func = func;
    r->entry_sp = R[4];
    r->landing = ss_landing_top;
    r->cbdepth = ss_callback_depth();
    r->tdepth = trace_depth ? trace_depth() : 0;
    r->thread = cur_thread();
    r->plugin = ss_plugin_top;
    r->land_ip = 0;
    ss_seh_top = r;
}

static _Thread_local struct {
    int valid;
    uctx c;
    uint64_t rax;
} pend;

void ss_seh_restore(ss_seh_reg *r)
{
    unsigned i;

    (void)r;
    if (!pend.valid) ss_stop("RtlUnwindEx", "a landing was entered with no pending unwind (internal)");
    pend.valid = 0;
    for (i = 0; i < 16; i++) R[i] = pend.c.g[i];
    R[0] = pend.rax;
    for (i = 6; i < 16; i++) X[i] = pend.c.x[i];
}

/* ---- RaiseException (pass 1) ---- */
/* Decision 0171 (diagnostic only): the MSVC delay-load helper raises VcppException(ERROR_SEVERITY_ERROR, ERROR_PROC_NOT_FOUND = 0xC06D007F) / (..., ERROR_MOD_NOT_FOUND = 0xC06D007E) with ExceptionInformation[0] =
 * a DelayLoadInfo: szDll at +0x18, dlp.szProcName at +0x28 (delayimp.h, 64-bit layout). Names them so that the missing import is found. */
static void delay_names(uint64_t args, char *dll, size_t dn, char *proc, size_t pn)
{
    uint64_t info = ld64(args), pd = info ? ld64(info + 0x18) : 0, pp = info ? ld64(info + 0x28) : 0;
    size_t q;

    snprintf(dll, dn, "?");
    snprintf(proc, pn, "?");
    for (q = 0; pd && q + 1 < dn; q++) { dll[q] = (char)ss_ld(pd + q, 1); dll[q + 1] = 0; if (!dll[q]) break; }
    for (q = 0; pp && q + 1 < pn; q++) { proc[q] = (char)ss_ld(pp + q, 1); proc[q + 1] = 0; if (!proc[q]) break; }
}

static void __attribute__((noreturn)) seh_dispatch_ctx(uint32_t code, uint32_t flags, uint32_t n, uint64_t args_guest,
                                                       const uint64_t *args_host, const uctx *raise_ctx, const char *api, const char *unhandled_tag)
{
    struct ss_seh_disp d;
    uint8_t recbuf[REC_SIZE + 16], ctxbuf[CTX_SIZE + 16], dcbuf[DC_SIZE + 16];
    uint64_t rec = ((uint64_t)(uintptr_t)recbuf + 15u) & ~UINT64_C(15), ctx = ((uint64_t)(uintptr_t)ctxbuf + 15u) & ~UINT64_C(15),
             dc = ((uint64_t)(uintptr_t)dcbuf + 15u) & ~UINT64_C(15);
    uint64_t k, trail_arg_ptr;
    uctx c;
    unsigned frames = 0;
    size_t used;
    char why[560];

    memset(&d, 0, sizeof d);
    d.raise = *raise_ctx;
    d.rec = rec;
    d.thread = cur_thread();
    d.pass = 1;
    d.code = code;
    d.flags = flags;
    d.nargs = n;
    d.ret_addr = d.raise.rip;

    /* EXCEPTION_RECORD (Learn: EXCEPTION_RECORD; RaiseException: "values specified ... can be retrieved ... GetExceptionInformation") */
    memset((void *)ss_addr(rec, REC_SIZE, 1), 0, REC_SIZE);
    ss_st(rec + 0x00, 4, code);                   /* the code as given (S-seh-record-code: bit 28 is not cleared) */
    ss_st(rec + 0x04, 4, flags & EXC_NONCONTINUABLE); /* S-seh-record-flags: EXCEPTION_NONCONTINUABLE only; EXCEPTION_SOFTWARE_ORIGINATE is not set */
    ss_st(rec + 0x08, 8, 0);
    ss_st(rec + 0x10, 8, d.ret_addr);             /* S-seh-exception-address: the guest's return address after the call of RaiseException (or faulting PC) */
    ss_st(rec + 0x18, 4, n);
    for (k = 0; k < n; k++) {
        uint64_t v = args_host ? args_host[k] : ld64(args_guest + 8 * k);
        ss_st(rec + 0x20 + 8 * k, 8, v);
    }

    trail_arg_ptr = args_host ? (rec + 0x20u) : args_guest;
    ss_seh_cur = &d;
    ia2_last_code = (uint32_t)code;
    ia2_last_args = (n >= 1 && args_host == NULL) ? args_guest : 0;
    trail_reset(trail_arg_ptr, n);
    c = d.raise;
    for (;;) {
        frame_t f;
        uctx next = c;

        if (++frames > FRAME_LIMIT) {
            snprintf(why, sizeof why, "more than 100000 frames searched (a loop in the virtual unwind)");
            record_append(why, sizeof why, strlen(why), 0);
            ss_stop(api, why);
        }
        stat_frames = frames;
        unwind_one(&next, &f, UNW_EHANDLER, api);
        trail_add(&f);
        if (f.handler_va) {
            uint64_t r;
            int32_t disp;

            ctx_to_guest(ctx, &c);
            make_dc(dc, &f, 0, ctx);
            r = ss_call_guest(f.handler_va, rec, f.establisher, ctx, dc);
            disp = (int32_t)(uint32_t)r;
            if (disp == 1) {
                /* ExceptionContinueSearch */
            } else if (disp == 0) {
                snprintf(why, sizeof why, "the handler of the frame at %#llx returned ExceptionContinueExecution (resuming after a handled exception is not modelled; decision 0132)", (unsigned long long)f.control_pc);
                ss_stop(api, why);
            } else {
                snprintf(why, sizeof why, "the handler of the frame at %#llx returned the disposition %d (nested and collided exceptions are not modelled)", (unsigned long long)f.control_pc, (int)disp);
                ss_stop(api, why);
            }
        }
        c = next;
        if (c.rip == 0) break;
    }
    snprintf(why, sizeof why, "exception code %#x, flags %#x, %u argument(s) raised; no frame-based handler took it (%u frames searched)", (unsigned)code, (unsigned)flags, (unsigned)n, frames);
    used = strlen(why);
    if (unhandled_tag && unhandled_tag[0]) used = rec_put(why, sizeof why, used, "%s", unhandled_tag);
    if ((code == 0xC06D007Fu || code == 0xC06D007Eu) && n >= 1 && args_host == NULL) {
        char dll[64], proc[96];

        delay_names(args_guest, dll, sizeof dll, proc, sizeof proc);
        used = rec_put(why, sizeof why, used, " [delay-load: dll %.60s proc %.90s]", dll, proc);
    }
    used = landed_append(why, sizeof why, used);
    record_append(why, sizeof why, used, 1);
    ss_stop(api, why);
    abort();
}

void ss_seh_raise(void)
{
    static const char api[] = "RaiseException";
    uint32_t code = (uint32_t)R[1], flags = (uint32_t)R[2], n = (uint32_t)R[8];
    uint64_t args = R[9];
    uctx rctx;
    unsigned i;
    char why[320];

    if (ss_seh_cur) {
        snprintf(why, sizeof why, "exception code %#x raised while another exception is being dispatched on this thread (collided and nested exceptions are not modelled, decision 0132)", (unsigned)code);
        ss_stop(api, why);
    }
    if (args != 0 && n > EXC_MAXIMUM_PARAMETERS) {
        snprintf(why, sizeof why, "exception code %#x: %u arguments (the page: the value must not exceed EXCEPTION_MAXIMUM_PARAMETERS = 15)", (unsigned)code, (unsigned)n);
        ss_stop(api, why);
    }
    if (args == 0) n = 0;
    memset(&rctx, 0, sizeof rctx);
    for (i = 0; i < 16; i++) rctx.g[i] = R[i];
    rctx.rip = ld64(R[4]);
    rctx.g[4] = R[4] + 8;
    for (i = 6; i < 16; i++) rctx.x[i] = X[i];
    seh_dispatch_ctx(code, flags, n, args, NULL, &rctx, api, NULL);
}

/* ---- Hardware NULL-page access violation (STATUS_ACCESS_VIOLATION = 0xC0000005) ---- */
typedef struct {
    uint64_t func, rf_end;
    uint8_t prolog;
    unsigned regf;
    uint64_t foff;
    uint64_t total_alloc;
    uint64_t alloc_before_fp;
    int has_fpreg;
} rf_info_t;

static int rf_frame_info(const img_t *im, uint64_t rfa, rf_info_t *out)
{
    uint64_t ui, total_alloc = 0, alloc_before_fp = 0;
    int first = 1, seen_fp = 0;
    unsigned guard = 0;

    memset(out, 0, sizeof *out);
    if (rfa < im->base || rfa + 12u > im->base + im->size) return 0;
    out->func = im->base + ld32(rfa);
    out->rf_end = im->base + ld32(rfa + 4);
    ui = im->base + (ld32(rfa + 8) & ~1u);
    for (;;) {
        uint8_t b0, prolog, ncodes, fr;
        uint64_t codes, tail;
        unsigned i;

        if (ui < im->base || ui + 4u > im->base + im->size) return 0;
        b0 = ld8(ui);
        prolog = ld8(ui + 1);
        ncodes = ld8(ui + 2);
        fr = ld8(ui + 3);
        if ((b0 & 7) != 1) return 0;
        codes = ui + 4;
        if (codes + 2ull * ((ncodes + 1u) & ~1u) > im->base + im->size) return 0;
        if (first) {
            out->prolog = prolog;
            out->regf = fr & 15u;
            out->foff = 16ull * (fr >> 4);
        }
        for (i = 0; i < ncodes; i++) {
            uint16_t slot = ld16(codes + 2ull * i);
            unsigned op = (slot >> 8) & 15u, info = slot >> 12;
            uint64_t v = 0;

            switch (op) {
            case 0: /* UWOP_PUSH_NONVOL */
                v = 8u;
                total_alloc += v;
                if (seen_fp) alloc_before_fp += v;
                break;
            case 1: /* UWOP_ALLOC_LARGE */
                if (info == 0) {
                    if (i + 1u >= ncodes) return 0;
                    v = 8ull * ld16(codes + 2ull * (i + 1));
                    i += 1;
                } else {
                    if (i + 2u >= ncodes) return 0;
                    v = (uint64_t)ld16(codes + 2ull * (i + 1)) | ((uint64_t)ld16(codes + 2ull * (i + 2)) << 16);
                    i += 2;
                }
                total_alloc += v;
                if (seen_fp) alloc_before_fp += v;
                break;
            case 2: /* UWOP_ALLOC_SMALL */
                v = 8ull * info + 8u;
                total_alloc += v;
                if (seen_fp) alloc_before_fp += v;
                break;
            case 3: /* UWOP_SET_FPREG */
                if (!out->regf) return 0;
                out->has_fpreg = 1;
                seen_fp = 1;
                break;
            case 4: /* UWOP_SAVE_NONVOL */
            case 8: /* UWOP_SAVE_XMM128 */
                if (i + 1u >= ncodes) return 0;
                i += 1;
                break;
            case 5: /* UWOP_SAVE_NONVOL_FAR */
            case 9: /* UWOP_SAVE_XMM128_FAR */
                if (i + 2u >= ncodes) return 0;
                i += 2;
                break;
            default:
                return 0;
            }
        }
        tail = ui + 4 + 2ull * ((ncodes + 1u) & ~1u);
        if ((b0 >> 3) & UNW_CHAININFO) {
            if (++guard > 64 || tail + 12u > im->base + im->size) return 0;
            ui = im->base + (ld32(tail + 8) & ~1u);
            first = 0;
            continue;
        }
        break;
    }
    out->total_alloc = total_alloc;
    out->alloc_before_fp = alloc_before_fp;
    return 1;
}

static int av_reaches_reg(const uctx *start, const ss_seh_reg *reg, uint64_t stk_lo, uint64_t stk_hi)
{
    uctx tmp = *start;
    unsigned k;

    for (k = 0; k < 64u; k++) {
        frame_t tf;

        if (!unwind_one_ex(&tmp, &tf, 0, NULL, 0, stk_lo, stk_hi)) return 0;
        if (tf.has_rf && tf.func == reg->func && tf.entry_sp == reg->entry_sp) return 1;
        if (tmp.rip == 0 || tmp.g[4] > reg->entry_sp + 8u) return 0;
    }
    return 0;
}

static int av_try_direct_callee(const uctx *cur, uint64_t call_slot, uint64_t ret_pc, const ss_seh_reg *reg, uint64_t stk_lo, uint64_t stk_hi, uctx *out)
{
    const img_t *im_ret = img_of(ret_pc), *im_q;
    uint64_t q_va, q_rfa, q_probe;
    int32_t disp;
    rf_info_t qi;
    uctx cand, step;
    frame_t tf;

    if (!im_ret || ret_pc < im_ret->base + 5u) return 0;
    if (ld8(ret_pc - 5u) != 0xE8u) return 0;
    disp = (int32_t)ld32(ret_pc - 4u);
    q_va = (uint64_t)((int64_t)ret_pc + (int64_t)disp);
    im_q = img_of(q_va);
    if (!im_q) return 0;
    q_rfa = find_rf(im_q, (uint32_t)(q_va - im_q->base));
    if (!q_rfa || !rf_frame_info(im_q, q_rfa, &qi) || qi.func != q_va) return 0;
    q_probe = q_va + (uint64_t)qi.prolog + 1u;
    if (q_probe >= qi.rf_end) return 0;
    cand = *cur;
    cand.rip = q_probe;
    step = cand;
    if (!unwind_one_ex(&step, &tf, 0, NULL, 0, stk_lo, stk_hi)) return 0;
    if (!tf.has_rf || tf.func != q_va || tf.entry_sp != call_slot || step.rip != ret_pc) return 0;
    if (!av_reaches_reg(&step, reg, stk_lo, stk_hi)) return 0;
    *out = cand;
    return 1;
}

/* Reconstructs a valid faulting guest context (rip + registers) rooted at the innermost active SEH registration `reg`
 * so Windows STATUS_ACCESS_VIOLATION (0xC0000005) can unwind through .pdata and reach enclosing except handlers. */
static int av_recover_ctx(const ss_seh_reg *reg, uctx *out)
{
    const img_t *im;
    uint64_t rfa, p_sp, fp_sp, stk_lo, stk_hi;
    rf_info_t pi;
    uctx cur, cand;
    unsigned i;

    im = img_of(reg->func);
    if (!im) return 0;
    rfa = find_rf(im, (uint32_t)(reg->func - im->base));
    if (!rfa || !rf_frame_info(im, rfa, &pi) || pi.func != reg->func) return 0;
    if (reg->entry_sp < pi.total_alloc + 0x10000u) return 0;
    p_sp = reg->entry_sp - pi.total_alloc;
    fp_sp = reg->entry_sp - pi.alloc_before_fp;
    if (R[4] > p_sp) return 0;
    guest_stack_bounds(R[4], reg->entry_sp, &stk_lo, &stk_hi);

    memset(&cur, 0, sizeof cur);
    for (i = 0; i < 16; i++) cur.g[i] = R[i];
    for (i = 6; i < 16; i++) cur.x[i] = X[i];

    /* Case A: fault directly inside `reg` itself at its post-prolog stack pointer (e.g. TStemExtractor.Create rep movsq). */
    if (R[4] == p_sp && reg->func + (uint64_t)pi.prolog + 1u < pi.rf_end) {
        cand = cur;
        cand.rip = reg->func + (uint64_t)pi.prolog + 1u;
        if (av_reaches_reg(&cand, reg, stk_lo, stk_hi)) {
            *out = cand;
            return 1;
        }
    }

    /* Case B & C: fault inside a callee below `reg` (leaf, non-SEH direct/indirect callee, or host callback). */
    if (R[4] < p_sp) {
        uint64_t scan_end = p_sp - 8u;
        uint64_t scan_lim = (scan_end > R[4] + 8192u) ? (R[4] + 8192u) : scan_end;
        uint64_t s;

        for (s = R[4]; s <= scan_lim; s += 8u) {
            uint64_t ret;

            if (!stack_readable(s, 8u, stk_lo, stk_hi)) continue;
            ret = ld64(s);
            if (ret != SS_CB_RETURN_ADDRESS && !img_of(ret)) continue;
            if (ret != SS_CB_RETURN_ADDRESS && av_try_direct_callee(&cur, s, ret, reg, stk_lo, stk_hi, out)) return 1;
            if (ret >= reg->func && ret < pi.rf_end && s != scan_end && s != R[4]) continue;
            cand = cur;
            cand.rip = ret;
            cand.g[4] = s + 8u;
            if (av_reaches_reg(&cand, reg, stk_lo, stk_hi)) {
                *out = cand;
                return 1;
            }
        }
        /* Last-resort callee fallback: resume unwind directly at `reg`'s call return address on [p_sp - 8]. */
        if (stack_readable(scan_end, 8u, stk_lo, stk_hi)) {
            uint64_t call_ret = ld64(scan_end);

            if (call_ret > reg->func + (uint64_t)pi.prolog && call_ret < pi.rf_end) {
                cand = cur;
                cand.rip = call_ret;
                cand.g[4] = p_sp;
                if (pi.has_fpreg) cand.g[pi.regf] = fp_sp + pi.foff;
                if (av_reaches_reg(&cand, reg, stk_lo, stk_hi)) {
                    *out = cand;
                    return 1;
                }
            }
        }
    }

    /* Case D: fault directly inside `reg` after a dynamic stack allocation (frame pointer still intact). */
    if (pi.has_fpreg && R[pi.regf] - pi.foff == fp_sp && reg->func + (uint64_t)pi.prolog + 1u < pi.rf_end) {
        cand = cur;
        cand.rip = reg->func + (uint64_t)pi.prolog + 1u;
        if (av_reaches_reg(&cand, reg, stk_lo, stk_hi)) {
            *out = cand;
            return 1;
        }
    }
    return 0;
}

void ss_seh_raise_av(uint64_t fault_addr, unsigned size, int is_write)
{
    static int av_probing;

    if (!av_probing && ss_seh_cur == NULL && ss_seh_top != NULL && ss_seh_top->thread == cur_thread()) {
        uctx av_ctx;
        int ok;

        av_probing = 1;
        ok = av_recover_ctx(ss_seh_top, &av_ctx);
        av_probing = 0;
        if (ok) {
            uint64_t params[2];

            params[0] = is_write ? 1u : 0u;
            params[1] = fault_addr;
            fprintf(stderr, "fle: warn: guest NULL-page access violation at %#llx (%u-byte %s) -> raising STATUS_ACCESS_VIOLATION via SEH (rip=%#llx)\n",
                    (unsigned long long)fault_addr, size, is_write ? "store" : "load", (unsigned long long)av_ctx.rip);
            seh_dispatch_ctx(0xC0000005u, 0u, 2u, 0u, params, &av_ctx, "AccessViolation", " [ss_null_av]");
        }
    }
    fprintf(stderr, "fle: guest NULL-page access violation at %#llx (%u-byte %s) [ss_null_av]\n",
            (unsigned long long)fault_addr, size, is_write ? "store" : "load");
    ss_fatal_stop("ss_seh_raise_av");
}

/* ntdll!RtlPcToFileHeader(PVOID PcValue rcx, PVOID *BaseOfImage rdx): PVOID. Learn: the base address of the image that contains PcValue; NULL (and *BaseOfImage = NULL) when none does.
 * The image table above holds the exe and every real module that is mapped, so it answers for any PC that lies in one of them. */
void ss_seh_pc_to_file_header(void)
{
    uint64_t pc = R[1], pb = R[2];
    const img_t *im = img_of(pc);
    uint64_t base = im ? im->base : 0;

    if (pb) ss_st(pb, 8, base);
    R[0] = base;
}

/* ---- RtlUnwindEx (pass 2, then the continuation at TargetIp) ---- */
void ss_seh_unwind_ex(void)
{
    static const char api[] = "RtlUnwindEx";
    uint64_t target_frame = R[1], target_ip = R[2], rec_in = R[8], retval = R[9], ctx_in = ss_arg(5);
    struct ss_seh_disp *d = ss_seh_cur;
    uint8_t ctxbuf[CTX_SIZE + 16], dcbuf[DC_SIZE + 16];
    uint64_t ctx = ((uint64_t)(uintptr_t)ctxbuf + 15u) & ~UINT64_C(15), dc = ((uint64_t)(uintptr_t)dcbuf + 15u) & ~UINT64_C(15), rec;
    uctx c;
    unsigned frames = 0, calls = 0;
    char why[700];

    if (!d) ss_stop(api, "called with no exception being dispatched on this thread (decision 0132 models RtlUnwindEx only as the continuation of RaiseException)");
    if (d->thread != cur_thread()) ss_stop(api, "the exception being dispatched belongs to another guest thread (the unwind would cross a thread switch)");
    if (target_frame == 0) ss_stop(api, "TargetFrame is NULL (an exit unwind is not modelled)");
    (void)ctx_in;   /* the page: the context "stores context during the unwind operation": the dispatcher uses its own buffer (S-seh-unwind-context) */
    rec = rec_in ? rec_in : d->rec;
    ss_st(rec + 4, 4, ld32(rec + 4) | EXC_UNWINDING);   /* S-seh-unwind-flags */
    d->pass = 2;
    trail_n = 0;
    c = d->raise;
    for (;;) {
        frame_t f;
        uctx next = c;
        int is_target;

        if (++frames > FRAME_LIMIT) {
            snprintf(why, sizeof why, "more than 100000 frames unwound (a loop in the virtual unwind)");
            record_append(why, sizeof why, strlen(why), 0);
            ss_stop(api, why);
        }
        unwind_one(&next, &f, UNW_UHANDLER, api);
        trail_add(&f);
        is_target = f.has_rf && f.establisher == target_frame;
        if (f.has_rf && f.establisher > target_frame) {
            snprintf(why, sizeof why, "the unwind passed TargetFrame %#llx without meeting a frame with that EstablisherFrame (STATUS_INVALID_UNWIND_TARGET)", (unsigned long long)target_frame);
            ss_stop(api, why);
        }
        if (f.handler_va) {
            uint64_t r;
            int32_t disp;

            if (is_target) ss_st(rec + 4, 4, ld32(rec + 4) | EXC_TARGET_UNWIND);
            ctx_to_guest(ctx, &c);
            make_dc(dc, &f, target_ip, ctx);
            calls++;
            stat_calls2 = calls;
            r = ss_call_guest(f.handler_va, rec, f.establisher, ctx, dc);
            disp = (int32_t)(uint32_t)r;
            if (disp != 1) {
                snprintf(why, sizeof why, "the handler of the frame at %#llx returned the disposition %d during the unwind (collided unwinds are not modelled)", (unsigned long long)f.control_pc, (int)disp);
                ss_stop(api, why);
            }
        }
        if (is_target) {
            ss_seh_reg *reg;
            uint64_t rsp_check = f.entry_sp;

            for (reg = ss_seh_top; reg; reg = reg->prev)
                if (reg->func == f.func && reg->entry_sp == rsp_check) break;
            if (!reg) {
                size_t used;
                unsigned shown = 0;
                ss_seh_reg *q;

                snprintf(why, sizeof why,
                         "the target frame is the function at %#llx (return address at %#llx), which has no landing registration: it was not lifted with its except landings (its except landing %#llx cannot be entered)",
                         (unsigned long long)f.func, (unsigned long long)rsp_check, (unsigned long long)target_ip);
                /* Decision 0171 (diagnostic): the registrations that exist, newest first (function, entry_sp) */
                used = strlen(why);
                for (q = ss_seh_top; q && shown < 6 && used + 40 < sizeof why; q = q->prev, shown++)
                    used += (size_t)snprintf(why + used, sizeof why - used, " [reg %#llx sp %#llx]", (unsigned long long)q->func, (unsigned long long)q->entry_sp);
                ss_stop(api, why);
            }
            if (reg->thread != cur_thread()) ss_stop(api, "the registration of the target frame belongs to another guest thread (the jump would cross a thread switch)");
            pend.valid = 1;
            pend.c = c;
            pend.rax = retval;
            reg->land_ip = target_ip;
            landed_record(d->code, d->flags, target_ip);
            ss_seh_top = reg;
            {
                uint32_t dropped = 0;
                for (ss_landing *lx = ss_landing_top; lx && lx != reg->landing; lx = lx->prev) dropped++;
                if (dropped) __atomic_fetch_sub(&ss_landing_active, dropped, __ATOMIC_RELEASE);
            }
            ss_landing_top = reg->landing;
            if (ss_callback_unwind_to) ss_callback_unwind_to(reg->cbdepth);
            else ss_callback_depth_set(reg->cbdepth);
            if (trace_set_depth) trace_set_depth(reg->tdepth);
            ss_plugin_top = reg->plugin;
            ss_seh_cur = NULL;
            _longjmp(reg->jb, 1);
        }
        c = next;
        if (c.rip == 0) {
            size_t used = (size_t)snprintf(why, sizeof why, "the unwind reached the end of the stack without meeting TargetFrame");

            record_append(why, sizeof why, used, 1);
            ss_stop(api, why);
        }
    }
}

int ss_direct_seh_body(uint32_t va) __attribute__((weak));

__attribute__((used, noinline)) void ss_seh_run(uint64_t func_va)
{
    ss_seh_reg sr;

    ss_seh_enter(&sr, func_va);
    if (SS_SEH_SETJMP(&sr) == 0) {
        if ((func_va >> 32) == 0 && ss_direct_seh_body && ss_direct_seh_body((uint32_t)func_va)) {
            /* direct wasm body ran */
        } else if (ss_interp_call) {
            ss_interp_call(func_va);
        } else {
            ss_dispatch_stop(func_va);
        }
    } else {
        ss_seh_land(&sr);
    }
    ss_seh_leave(&sr);
}

__attribute__((used, noinline)) void ss_landing_run(uint64_t land_va)
{
    ss_landing lj;

    ss_landing_push(&lj, land_va, R[4]);
    if (SS_LANDING_SETJMP(&lj) == 0) {
        ss_dispatch_nolanding(land_va);
    } else {
        ss_dispatch_nolanding(land_va);
    }
    ss_landing_pop(&lj);
}
