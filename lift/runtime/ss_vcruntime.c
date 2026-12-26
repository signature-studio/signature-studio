/* Issue #3391 (Type-B B1-3a): the MSVC x64 run-time type information of vcruntime140: __RTDynamicCast, __RTtypeid and __RTCastToVoid. The arguments are in
 * R[1] (rcx), R[2] (rdx), R[8] (r8), R[9] (r9) and ss_arg(5) (the fifth, on the guest stack); a result is in R[0].
 *
 * The vtable of a polymorphic object holds the Complete Object Locator (COL) at vtable[-1]. The fields are the x64 layout: each RVA is a 32-bit offset from
 * the image base, and the COL's own RVA (pSelf) gives that base.
 *   COL (24 B): signature (1 = x64), offset (the displacement of the vfptr's sub-object in the complete object), cdOffset (the constructor displacement, not
 *               read here), pTypeDescriptor, pClassDescriptor, pSelf.
 *   CHD (16 B): signature, attributes, numBaseClasses, pBaseClassArray (the RVA of an array of the RVAs of the Base Class Descriptors).
 *   BCD (28 B): pTypeDescriptor, numContainedBases, the PMD (mdisp, pdisp, vdisp), attributes, pClassDescriptor.
 * The complete object is the vfptr's address less COL.offset. A base is at complete + mdisp. When pdisp >= 0 the base is virtual: its vbptr is at
 * complete + mdisp + pdisp, and the base is vbptr + (the 32-bit entry at the vbtable + vdisp). The fields are signed, and so are the displacements.
 * A COL that is not the x64 layout (signature 0) is not modelled: the run stops by name. */
#include <stdint.h>
#include <stdio.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_vcruntime.h"

#define RTTI_X64_SIGNATURE 1u

static int64_t rtti_i32(uint64_t a)
{
    return (int32_t)ss_ld(a, 4);
}

/* The COL that the vtable of the object names, the object's vfptr being at vfptr_at. */
static uint64_t rtti_col(uint64_t vfptr_at, const char *api)
{
    uint64_t col = ss_ld(ss_ld(vfptr_at, 8) - 8u, 8);

    if (ss_ld(col, 4) != RTTI_X64_SIGNATURE) ss_stop(api, "a Complete Object Locator that is not the x64 layout (signature 0) is not modelled: the run stops here");
    return col;
}

static uint64_t rtti_base(uint64_t col)
{
    return col - ss_ld(col + 20, 4);
}

/* The address of the base that a Base Class Descriptor describes, in the complete object at complete. */
static uint64_t rtti_base_at(uint64_t complete, uint64_t bcd)
{
    uint64_t p = complete + (uint64_t)rtti_i32(bcd + 8);
    int64_t pdisp = rtti_i32(bcd + 12);

    if (pdisp >= 0) {
        uint64_t vbptr = p + (uint64_t)pdisp;

        p = vbptr + (uint64_t)rtti_i32(ss_ld(vbptr, 8) + (uint64_t)rtti_i32(bcd + 16));
    }
    return p;
}

/* __RTDynamicCast(inptr, VfDelta, SrcType, TargetType, isReference): the vfptr of the object is at inptr + VfDelta. The target is the base of the complete
 * object whose TypeDescriptor is TargetType. SrcType is not read, since the search covers every base of the complete object. One match gives the pointer to
 * that base. No match, or two matches (an ambiguous base), fails: a pointer cast gives NULL, and a reference cast stops the run (std::bad_cast is not
 * modelled). A NULL inptr fails in the same way. */
void ss_imp___RTDynamicCast(void)
{
    uint64_t target = R[9];
    uint64_t hit = 0, vfptr_at, col, base, complete, chd, bca;
    uint32_t n, i, matches = 0;

    R[0] = 0;
    if (R[1] != 0) {
        vfptr_at = R[1] + (uint64_t)(int64_t)(int32_t)R[2];
        col = rtti_col(vfptr_at, "__RTDynamicCast");
        base = rtti_base(col);
        complete = vfptr_at - (uint64_t)rtti_i32(col + 4);
        chd = base + ss_ld(col + 16, 4);
        n = (uint32_t)ss_ld(chd + 8, 4);
        bca = base + ss_ld(chd + 12, 4);
        for (i = 0; i < n; i++) {
            uint64_t bcd = base + ss_ld(bca + 4u * i, 4);

            if (base + ss_ld(bcd, 4) == target) {
                hit = bcd;
                matches++;
            }
        }
        if (matches == 1) {
            R[0] = rtti_base_at(complete, hit);
            return;
        }
    }
    if ((uint32_t)ss_arg(5) != 0) ss_stop("__RTDynamicCast", "a reference cast that fails (std::bad_cast) is not modelled: the run stops here");
}

/* __RTtypeid(inptr): the type_info of the complete object, which is the TypeDescriptor that the COL names. A NULL inptr throws std::bad_typeid, which is not
 * modelled: the run stops here. */
void ss_imp___RTtypeid(void)
{
    uint64_t inptr = R[1];
    uint64_t col;

    if (inptr == 0) ss_stop("__RTtypeid", "typeid of a NULL pointer throws std::bad_typeid, which is not modelled: the run stops here");
    col = rtti_col(inptr, "__RTtypeid");
    R[0] = rtti_base(col) + ss_ld(col + 12, 4);
}

/* __RTCastToVoid(inptr): the complete object, that is the vfptr's address less COL.offset. A NULL inptr gives NULL. */
void ss_imp___RTCastToVoid(void)
{
    uint64_t inptr = R[1];

    R[0] = 0;
    if (inptr != 0) R[0] = inptr - (uint64_t)rtti_i32(rtti_col(inptr, "__RTCastToVoid") + 4);
}

/* ---- C++ exception handling, EH3 (__CxxFrameHandler3, x64; Issue #3042, B1-3) ----
 * The handler data of a frame is the RVA of its FuncInfo (magic 0x19930520). A throw carries ExceptionInformation { magic 0x19930520, object, ThrowInfo,
 * ImageBase }: the RVAs of the ThrowInfo are relative to the thrower's image (the fourth entry). A record with fewer than four entries has no thrower image, so it is
 * not read as a C++ throw and stops the run by name.
 *   FuncInfo (36 B): magicNumber, maxState, dispUnwindMap, nTryBlocks, dispTryBlockMap, nIPMapEntries, dispIPtoStateMap, dispESTypeList, EHFlags.
 *   UnwindMapEntry (8 B): toState, dispAction (0 when no action).
 *   TryBlockMapEntry (20 B): tryLow, tryHigh, catchHigh, nCatches, dispHandlerArray.
 *   HandlerType (16 B): adjectives, dispType (0 for catch(...)), dispCatchObj, dispOfHandler.
 *   IPtoStateMapEntry (8 B): ipFromRVA, state (the state of every IP from ipFromRVA on, until the next entry).
 *   ThrowInfo (16 B): attributes, pmfnUnwind, pForwardCompat, pCatchableTypeArray.
 *   CatchableTypeArray: nCatchableTypes, then one RVA of a CatchableType per type; CatchableType (28 B): properties, pType, thisDisplacement, sizeOrOffset,
 *   copyFunction. TypeDescriptor: pVFTable, spare, then the decorated name at +0x10.
 * The state of a frame is that of ControlPc - 1 (ControlPc is a return address for every frame that a throw passes). Pass 1 (the search) answers
 * ExceptionContinueSearch (1) when no catch of the try blocks that hold the state takes the thrown type. A take is not modelled: the catch funclet runs
 * inside the frame and its return value is the resumption, which the image does not name, so the run stops by name. Pass 2 (EXC_UNWINDING) continues when the
 * states from the frame's state down to -1 have no unwind action (a destructor of the frame's objects); an action stops the run by name.
 * Every table of the image is probed (ss_guest_readable) before it is read, and a count over EH3_MAX_ENTRIES stops the run by name: a malformed FuncInfo never traps
 * the host. The ExceptionRecord and the DispatcherContext are the host's records (ss_seh.c) and are read without a probe.
 * Not modelled here (each stops the run by name, or is outside this file): the throw itself (_CxxThrowException, ss_env.c), the EH4 layout, the catch funclet
 * and its resumption (the landing), the destructor's unwind action, __current_exception(_context) and the per-thread count of uncaught exceptions.
 * Reachability: a C++ throw stops in _CxxThrowException before any SEH dispatch (ss_seh.c), so no product run reaches this handler yet; the harness of
 * vcruntime_eh.rs calls it directly with the records of the unwinder. */
#define EH3_MAGIC 0x19930520u
#define EXC_UNWINDING_FLAG 0x02u
#define EH3_MAX_NAME 120u
#define EH3_MAX_TYPE_NAME 4096u
#define EH3_MAX_ENTRIES 0x10000u

static int32_t eh3_s32(uint64_t a)
{
    return (int32_t)ss_ld(a, 4);
}

static uint64_t eh3_rva(uint64_t image, uint64_t rva_field)
{
    return image + (uint32_t)ss_ld(rva_field, 4);
}

int ss_guest_readable(uint64_t a) __attribute__((weak));

/* Whether the guest range [a, a + n) passes the probe ss_guest_readable (ss_thread.c; without the probe nothing is readable). As in ss_env.c, the first and the
 * last byte are probed, and a NULL or low-page address and a wrapped range are refused before the probe, since the probe may accept them (ss_thread_wasm.c).
 * The upper bound of ss_env.c (0xFFFF0000) is not copied: the tests' harness keeps its data at native addresses above that bound, so the bound would refuse
 * every table of the harness. In the wasm build the probe checks the linear memory size, so an address above 0xFFFF0000 is accepted only when the memory is
 * nearly 4 GiB (the largest wasm32 memory). */
static int eh3_readable(uint64_t a, uint64_t n)
{
    if (n == 0) return 1;
    if (a < UINT64_C(0x10000) || a > UINT64_MAX - n) return 0;
    return ss_guest_readable != NULL && ss_guest_readable(a) != 0 && ss_guest_readable(a + n - 1u) != 0;
}

/* A table that a malformed FuncInfo points at must stop the run by name, not trap the host: the range is probed before it is read. */
static void eh3_need(uint64_t a, uint64_t n, const char *what)
{
    char why[200];

    if (eh3_readable(a, n)) return;
    snprintf(why, sizeof why, "%s at %#llx is not readable (a malformed FuncInfo): the run stops here", what, (unsigned long long)a);
    ss_stop("__CxxFrameHandler3", why);
}

/* A count over EH3_MAX_ENTRIES is a malformed FuncInfo (no table of a real module is that large). */
static void eh3_count(uint32_t n, const char *what)
{
    char why[200];

    if (n <= EH3_MAX_ENTRIES) return;
    snprintf(why, sizeof why, "%s has %u entries, more than the %u the run reads (a malformed FuncInfo): the run stops here", what, (unsigned)n, (unsigned)EH3_MAX_ENTRIES);
    ss_stop("__CxxFrameHandler3", why);
}

/* The state of the IP at rva: the state of the last IP-to-state entry at or below it, or -1 before the first entry. */
static int32_t eh3_state(uint64_t image, uint64_t fi, uint32_t rva)
{
    uint64_t map = eh3_rva(image, fi + 24);
    uint32_t n = (uint32_t)ss_ld(fi + 20, 4), i;
    int32_t state = -1;

    eh3_count(n, "the IP-to-state map");
    eh3_need(map, 8ull * n, "the IP-to-state map");
    for (i = 0; i < n; i++) {
        uint64_t e = map + 8ull * i;

        if ((uint32_t)ss_ld(e, 4) > rva) break;
        state = eh3_s32(e + 4);
    }
    return state;
}

/* Whether two TypeDescriptors name the same type (the decorated names; the same descriptor always matches). */
static int eh3_same_type(uint64_t a, uint64_t b)
{
    uint32_t i;

    if (a == b) return 1;
    for (i = 0; i < EH3_MAX_TYPE_NAME; i++) {
        uint64_t c;

        eh3_need(a + 0x10 + i, 1, "a TypeDescriptor name");
        eh3_need(b + 0x10 + i, 1, "a TypeDescriptor name");
        c = ss_ld(a + 0x10 + i, 1);
        if (c != ss_ld(b + 0x10 + i, 1)) return 0;
        if (!c) return 1;
    }
    ss_stop("__CxxFrameHandler3", "a TypeDescriptor name is longer than 4096 bytes (a malformed type): the run stops here");
}

/* Whether the thrown type (the CatchableTypeArray of the ThrowInfo ti, RVAs relative to thr_image) includes the TypeDescriptor td. */
static int eh3_thrown_is(uint64_t thr_image, uint64_t ti, uint64_t td)
{
    uint64_t arr;
    uint32_t n, i;

    eh3_need(ti, 16, "a ThrowInfo");
    arr = eh3_rva(thr_image, ti + 12);
    eh3_need(arr, 4, "a CatchableTypeArray");
    n = (uint32_t)ss_ld(arr, 4);
    eh3_count(n, "the CatchableTypeArray");
    eh3_need(arr, 4 + 4ull * n, "a CatchableTypeArray");
    for (i = 0; i < n; i++) {
        uint64_t ct = thr_image + (uint32_t)ss_ld(arr + 4 + 4ull * i, 4);

        eh3_need(ct, 28, "a CatchableType");
        if (eh3_same_type(eh3_rva(thr_image, ct + 4), td)) return 1;
    }
    return 0;
}

static void eh3_type_name(uint64_t td, char *dst, size_t cap)
{
    size_t i;

    for (i = 0; i + 1 < cap && i < EH3_MAX_NAME; i++) {
        if (!eh3_readable(td + 0x10 + i, 1)) break;
        dst[i] = (char)ss_ld(td + 0x10 + i, 1);
        if (!dst[i]) return;
    }
    dst[i] = 0;
}

void ss_imp___CxxFrameHandler3(void)
{
    uint64_t rec = R[1], dc = R[9], pc = ss_ld(dc, 8), image = ss_ld(dc + 8, 8), hd = ss_ld(dc + 0x38, 8);
    uint64_t fi;
    uint32_t rva = (uint32_t)(pc - image) - 1u, nargs = (uint32_t)ss_ld(rec + 0x18, 4);
    uint64_t ti = nargs >= 4 ? ss_ld(rec + 0x30, 8) : 0;
    uint64_t thr_image = nargs >= 4 ? ss_ld(rec + 0x38, 8) : 0;
    int32_t state, max_state, i;
    char name[EH3_MAX_NAME + 1], why[400];

    R[0] = 1;
    eh3_need(hd, 4, "the handler data");
    fi = image + (uint32_t)ss_ld(hd, 4);
    eh3_need(fi, 36, "the FuncInfo");
    if (ss_ld(fi, 4) != EH3_MAGIC) ss_stop("__CxxFrameHandler3", "a FuncInfo that is not the EH3 layout (magic is not 0x19930520; the EH4 layout is not modelled): the run stops here");
    if (nargs < 4 || ss_ld(rec + 0x20, 8) != EH3_MAGIC || ti == 0) ss_stop("__CxxFrameHandler3", "an exception that is not a C++ throw (fewer than four ExceptionInformation entries, or ExceptionInformation[0] is not the EH3 magic): the run stops here");
    state = eh3_state(image, fi, rva);
    max_state = eh3_s32(fi + 4);
    if ((ss_ld(rec + 4, 4) & EXC_UNWINDING_FLAG) == 0) {
        uint64_t tm = eh3_rva(image, fi + 16);
        uint32_t ntry = (uint32_t)ss_ld(fi + 12, 4), t, c;

        eh3_count(ntry, "the TryBlockMap");
        eh3_need(tm, 20ull * ntry, "the TryBlockMap");
        for (t = 0; t < ntry; t++) {
            uint64_t e = tm + 20ull * t;
            uint64_t harr;
            uint32_t nc;

            if (state < eh3_s32(e) || state > eh3_s32(e + 4)) continue;
            harr = eh3_rva(image, e + 16);
            nc = (uint32_t)ss_ld(e + 12, 4);
            eh3_count(nc, "the HandlerType array");
            eh3_need(harr, 16ull * nc, "the HandlerType array");
            for (c = 0; c < nc; c++) {
                uint32_t dt = (uint32_t)ss_ld(harr + 16ull * c + 4, 4);
                uint64_t td = dt ? image + dt : 0;

                if (td) eh3_need(td, 0x10, "a TypeDescriptor");
                if (td == 0 || eh3_thrown_is(thr_image, ti, td)) {
                    if (td) eh3_type_name(td, name, sizeof name);
                    else snprintf(name, sizeof name, "...");
                    snprintf(why, sizeof why, "a catch (%s) of the frame at %#llx takes the thrown type: the catch funclet and its resumption are not modelled (the run stops here)",
                             name, (unsigned long long)pc);
                    ss_stop("__CxxFrameHandler3", why);
                }
            }
        }
        return;
    }
    {
        uint64_t um = eh3_rva(image, fi + 8);

        eh3_count((uint32_t)max_state, "the UnwindMap");
        eh3_need(um, 8ull * (uint32_t)max_state, "the UnwindMap");
        for (i = 0; state >= 0 && state < max_state && i <= max_state; i++) {
            uint64_t e = um + 8ull * (uint32_t)state;

            if (ss_ld(e + 4, 4) != 0) {
                snprintf(why, sizeof why, "the unwind of the frame at %#llx runs a destructor (unwind action of state %d): the unwind actions are not modelled (the run stops here)",
                         (unsigned long long)pc, (int)state);
                ss_stop("__CxxFrameHandler3", why);
            }
            state = eh3_s32(e);
        }
    }
}
