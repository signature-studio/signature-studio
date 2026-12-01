/* x87 FPU control state for fe-lift output. See ss_x87ctl.h. */
#include <stdint.h>

#include "ss_runtime.h"
#include "ss_x87ctl.h"

_Thread_local ss_x87_state ss_x87 = { 0x037F, 0x0000, 0xFFFF };

void ss_x87_store_cw(uint64_t a) {
    ss_st(a, 2, ss_x87.cw);
}

void ss_x87_load_cw(uint64_t a) {
    uint16_t v = (uint16_t)ss_ld(a, 2);
    ss_x87.cw = (uint16_t)((v & 0x1F3Fu) | 0x0040u);
}

void ss_x87_store_sw(uint64_t a) {
    ss_st(a, 2, ss_x87.sw);
}

uint16_t ss_x87_sw(void) {
    return ss_x87.sw;
}

void ss_x87_clex(void) {
    ss_x87.sw &= (uint16_t)~0x80FFu;
}

void ss_x87_init(void) {
    ss_x87.cw = 0x037F;
    ss_x87.sw = 0x0000;
    ss_x87.tw = 0xFFFF;
}
