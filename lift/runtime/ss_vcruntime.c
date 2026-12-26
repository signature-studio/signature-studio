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
