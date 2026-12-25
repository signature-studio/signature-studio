/* vcruntime140 run-time type information (Issue #3034 for __RTDynamicCast; Issue #3042, B1-3 for __RTtypeid and __RTCastToVoid), answered from the x64 RTTI of a
 * complete object. The Complete Object Locator (COL) is at vtable[-1]; pSelf gives the image base for its RVAs. The base class array lists subobjects in
 * preorder. Each base class descriptor specifies its subtree length and a pointer-to-member displacement (PMD) to place the subobject. */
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

static uint64_t rtti_complete(uint64_t vfptr_at, uint64_t col)
{
    uint64_t cd_offset = ss_ld(col + 8, 4);
    uint64_t complete = vfptr_at - (uint64_t)rtti_i32(col + 4);

    if (cd_offset) complete -= (uint64_t)rtti_i32(vfptr_at - cd_offset);
    return complete;
}

static uint64_t rtti_subobject(uint64_t complete, uint64_t bcd)
{
    int64_t pdisp = rtti_i32(bcd + 12);
    uint64_t p = complete;

    if (pdisp >= 0) {
        p += (uint64_t)pdisp;
        p += (uint64_t)rtti_i32(ss_ld(p, 8) + (uint64_t)rtti_i32(bcd + 16));
    }
    return p + (uint64_t)rtti_i32(bcd + 8);
}

static int rtti_same_type(uint64_t a, uint64_t b)
{
    if (a == b) return 1;
    /* Two images can emit different TypeDescriptors for the same decorated name. */
    if (!a || !b) return 0;
    for (a += 16, b += 16;; a++, b++) {
        uint64_t c = ss_ld(a, 1);

        if (c != ss_ld(b, 1)) return 0;
        if (!c) return 1;
    }
}

enum {
    BCD_NOTVISIBLE = 0x01,
    BCD_AMBIGUOUS = 0x02,
    BCD_PRIVORPROTBASE = 0x04,
    BCD_PRIVORPROTINCOMPOBJ = 0x08,
    BCD_HASPCHD = 0x40,
    CHD_MULTINH = 0x01,
};

static uint64_t rtti_bcd(uint64_t base, uint64_t chd, uint32_t i)
{
    uint64_t bca = base + ss_ld(chd + 12, 4);

    return base + ss_ld(bca + 4ull * i, 4);
}

static int rtti_public_from_target(uint64_t base, uint64_t chd, uint32_t target_i, uint64_t target_bcd,
                                  uint32_t source_i, uint64_t source_bcd)
{
    uint64_t local_chd;
    uint32_t i;

    if (ss_ld(target_bcd + 20, 4) & BCD_HASPCHD) {
        local_chd = base + ss_ld(target_bcd + 24, 4);
        i = source_i - target_i;
        if (i >= ss_ld(local_chd + 8, 4)) return 0;
        source_bcd = rtti_bcd(base, local_chd, i);
    } else if (target_i != 0) {
        /* Without a local CHD, a single-inheritance chain still exposes each direct edge. */
        if (!(ss_ld(chd + 4, 4) & CHD_MULTINH)) {
            for (i = target_i + 1; i <= source_i; i++)
                if (ss_ld(rtti_bcd(base, chd, i) + 20, 4) & BCD_PRIVORPROTBASE) return 0;
        }
        return 1;
    }
    return !(ss_ld(source_bcd + 20, 4) & (BCD_NOTVISIBLE | BCD_PRIVORPROTBASE | BCD_PRIVORPROTINCOMPOBJ));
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
    R[0] = rtti_complete(R[1], col);
}

void ss_imp___RTDynamicCast(void)
{
    uint64_t col, base, chd, complete, source, down = 0, cross = 0, first_target = 0, target_bcd = 0;
    uint32_t n, i, target_i = 0, target_bases = 0;
    int public_source = 0, ambiguous_cross = 0;

    R[0] = 0;
    if (!R[1]) return;
    /* RCX already points at the vfptr. VfDelta is the displacement from the static source subobject to that vfptr. */
    col = rtti_col("__RTDynamicCast", R[1]);
    source = R[1] - (uint64_t)(int64_t)(int32_t)R[2];
    base = rtti_base(col);
    complete = rtti_complete(R[1], col);
    chd = base + ss_ld(col + 16, 4);
    n = (uint32_t)ss_ld(chd + 8, 4);
    for (i = 0; i < n; i++) {
        uint64_t bcd = rtti_bcd(base, chd, i), type = base + ss_ld(bcd, 4);
        uint32_t attrs = (uint32_t)ss_ld(bcd + 20, 4);

        /* A class cannot inherit from itself, so candidate target subtrees cannot nest. */
        if (rtti_same_type(type, R[9])) {
            uint64_t p = rtti_subobject(complete, bcd);

            target_bcd = bcd;
            target_i = i;
            target_bases = (uint32_t)ss_ld(bcd + 4, 4);
            if ((attrs & BCD_AMBIGUOUS) || (first_target && first_target != p)) ambiguous_cross = 1;
            first_target = p;
            if (!(attrs & (BCD_NOTVISIBLE | BCD_PRIVORPROTBASE | BCD_PRIVORPROTINCOMPOBJ))) cross = p;
        }
        if (!rtti_same_type(type, R[8]) || rtti_subobject(complete, bcd) != source) continue;
        if (target_bcd && i == target_i) {
            R[0] = source;
            return;
        }
        if (!(attrs & (BCD_NOTVISIBLE | BCD_PRIVORPROTBASE | BCD_PRIVORPROTINCOMPOBJ))) public_source = 1;
        if (target_bcd && i - target_i <= target_bases &&
            rtti_public_from_target(base, chd, target_i, target_bcd, i, bcd)) {
            uint64_t p = rtti_subobject(complete, target_bcd);

            if (down && down != p) goto failed;
            down = p;
        }
    }
    R[0] = down ? down : (public_source && !ambiguous_cross ? cross : 0);
    if (R[0]) return;
failed:
    if ((uint32_t)ss_arg(5) != 0) ss_stop("__RTDynamicCast", "a reference cast that fails (std::bad_cast) is not modelled: the run stops here");
}
