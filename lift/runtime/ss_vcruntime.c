/* vcruntime140 run-time type information (Issue #3042, B1-3): __RTDynamicCast, __RTtypeid and __RTCastToVoid, answered from the x64 RTTI of a complete object.
 * The compiler puts the Complete Object Locator (COL) at vtable[-1] (an 8-byte pointer on x64). Its 32-bit fields are RVAs from the image base, and pSelf (the
 * COL's own RVA) gives that base. The Class Hierarchy Descriptor lists the complete object and each of its bases, and a base's PMD (mdisp, pdisp, vdisp) places
 * it: a virtual base is found through the vbtable that the vbptr at pdisp points to.
 * A target that matches one entry gives the adjusted pointer; no match, or two (an ambiguous base), gives NULL. SrcType (R8) is not read: the target is searched
 * among all bases of the complete object. What throws a C++ exception stops the run by name (the exception is not modelled, see ss_env.c): a failing reference
 * cast (std::bad_cast), a typeid of NULL (std::bad_typeid), and a COL whose signature is not 1 (not the x64 layout). */
#include <stdint.h>

#include "ss_runtime.h"
#include "ss_env.h"
#include "ss_vcruntime.h"

static int64_t rtti_i32(uint64_t a)
{
    return (int32_t)ss_ld(a, 4);
}

/* The COL of the object whose vfptr is at vfptr_at. */
static uint64_t rtti_col(const char *api, uint64_t vfptr_at)
{
    uint64_t col = ss_ld(ss_ld(vfptr_at, 8) - 8u, 8);

    if (ss_ld(col, 4) != 1) ss_stop(api, "a Complete Object Locator whose signature is not 1 (the x64 layout; signature 0 is the x86 layout) is not modelled: the run stops here");
    return col;
}

/* The image base: pSelf (COL + 20) is the COL's own RVA. */
static uint64_t rtti_base(uint64_t col)
{
    return col - ss_ld(col + 20, 4);
}

void ss_imp___RTtypeid(void)
{
    uint64_t col;

    if (R[1] == 0) ss_stop("__RTtypeid", "typeid of a NULL pointer throws std::bad_typeid, a C++ exception that is not modelled: the run stops here");
    col = rtti_col("__RTtypeid", R[1]);
    R[0] = rtti_base(col) + ss_ld(col + 12, 4);
}

void ss_imp___RTCastToVoid(void)
{
    uint64_t col;

    R[0] = 0;
    if (R[1] == 0) return;
    col = rtti_col("__RTCastToVoid", R[1]);
    R[0] = R[1] - (uint64_t)rtti_i32(col + 4);
}

void ss_imp___RTDynamicCast(void)
{
    uint64_t vfptr_at, col, base, chd, bca, complete, hit = 0;
    uint32_t n, i, matches = 0;

    R[0] = 0;
    if (R[1] != 0) {
        vfptr_at = R[1] + (uint64_t)(int64_t)(int32_t)R[2];
        col = rtti_col("__RTDynamicCast", vfptr_at);
        base = rtti_base(col);
        complete = vfptr_at - (uint64_t)rtti_i32(col + 4);
        chd = base + ss_ld(col + 16, 4);
        n = (uint32_t)ss_ld(chd + 8, 4);
        bca = base + ss_ld(chd + 12, 4);
        for (i = 0; i < n; i++) {
            uint64_t bcd = base + ss_ld(bca + 4u * i, 4);

            if (base + ss_ld(bcd, 4) == R[9]) {
                hit = bcd;
                matches++;
            }
        }
        if (matches == 1) {
            uint64_t p = complete + (uint64_t)rtti_i32(hit + 8);
            int64_t pdisp = rtti_i32(hit + 12);

            if (pdisp >= 0) {
                uint64_t vbptr = p + (uint64_t)pdisp;

                p = vbptr + (uint64_t)rtti_i32(ss_ld(vbptr, 8) + (uint64_t)rtti_i32(hit + 16));
            }
            R[0] = p;
            return;
        }
    }
    if ((uint32_t)ss_arg(5) != 0) ss_stop("__RTDynamicCast", "a reference cast that fails (std::bad_cast) is not modelled: the run stops here");
}
