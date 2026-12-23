/* Answers to the msvcp140.dll stream and locale names (Issue #2928, IMP-01): the basic_ios / basic_streambuf / basic_ostream / basic_istream / basic_iostream
 * members, ios_base::good, the std::locale and std::_Syserror_map names, the manipulators, and the data import std::cout.
 * The names are the MSVC x64 decorated names of the msvcp140.dll exports (the rows are the tail of harness/seeds/ship6-imports.txt; the data row is
 * DATA_ROWS of imports_table.rs); the function names here are the sanitized forms. A call follows the MSVC x64 ABI: this in RCX, the arguments in RDX, R8, R9
 * (R[1], R[2], R[8], R[9]); the caller passes the hidden result pointer in RDX for a member function (fpos) and in RCX for a free function (_Smanip).
 * RAX returns that address.
 *
 * The output is discarded: every stream is a stream with no buffer and no output device, so a write returns the count it was given, a read returns EOF (-1), and
 * the state of a stream is never set (good() is true). The streams are not constructed in guest memory: a constructor and a destructor do nothing, and no vtable
 * is written (a stream object is only ever used through the functions of this file).
 *
 * std::cout is a data import: its IAT slot holds the address of ss_msvcp_cout_obj (ss_iat_data_value, which image.c calls for every slot it fills), and the guest
 * loads that address into RCX as the this pointer of the member functions above. The fixed objects are zero-filled and no function here reads them. */
#include <stdint.h>
#include <string.h>

#include "ss_runtime.h"
#include "ss_imports.h"
#include "ss_env.h"
#include "ss_modules.h"

#define SS_MSVCP_EOF 0xFFFFFFFFu
#define SS_MSVCP_FPOS_OFF 0u            /* fpos<_Mbstatet>: streamoff, fpos_t, _Mbstatet (8 bytes each) */
#define SS_MSVCP_FPOS_FILEPOS 8u
#define SS_MSVCP_FPOS_STATE 16u
#define SS_MSVCP_SMANIP_FN 0u           /* _Smanip<long long>: the function pointer at offset 0, the argument at offset 8 */
#define SS_MSVCP_SMANIP_ARG 8u
#define SS_MSVCP_SELF R[1]              /* this */

uint8_t ss_msvcp_cout_obj[256] __attribute__((aligned(16)));          /* std::cout, a basic_ostream<char> (smaller than 256 bytes on x64) */
uint8_t ss_msvcp_locale_classic_obj[16] __attribute__((aligned(16))); /* std::locale::classic(): 16 zero bytes, the object behind the reference (no function reads it) */
static const char ss_msvcp_syserror_text[] = "unknown error";

extern const ss_data_slot ss_data_slots[] __attribute__((weak));
extern const uint64_t ss_data_slot_count __attribute__((weak));
extern const ss_resp_entry ss_resp_table[] __attribute__((weak));
extern const uint64_t ss_resp_count __attribute__((weak));

/* The value that the IAT slot at `slot` of a data import holds (the table ss_data_slots that gen-tables emits into common.c). image.c calls this for every import
 * slot that it fills; 0 means that the slot names no data row, and the slot then holds its own VA, as a function's slot does. */
uint64_t ss_iat_data_value(uint64_t slot)
{
    if (ss_data_slots == NULL) return 0;
    for (uint64_t k = 0; k < ss_data_slot_count; k++)
        if (ss_data_slots[k].va == slot) return (uint64_t)(uintptr_t)ss_data_slots[k].object;
    return 0;
}

void ss_imp_msvcp_basic_ios_ctor(void) { }
void ss_imp_msvcp_basic_ios_dtor(void) { }
void ss_imp_msvcp_basic_streambuf_ctor(void) { }
void ss_imp_msvcp_basic_streambuf_dtor(void) { }
void ss_imp_msvcp_basic_ostream_ctor(void) { }
void ss_imp_msvcp_basic_istream_ctor(void) { }
void ss_imp_msvcp_basic_istream_dtor(void) { }
void ss_imp_msvcp_basic_iostream_ctor(void) { }
void ss_imp_msvcp_basic_iostream_dtor(void) { }

/* basic_ios::widen(char): the character itself (the C locale maps every byte to itself). */
void ss_imp_msvcp_basic_ios_widen(void)
{
    R[0] = (uint8_t)R[2];
}

/* ios_base::good(): the stream never has an error state, so good() is true. */
void ss_imp_msvcp_ios_base_good(void)
{
    R[0] = 1;
}

void ss_imp_msvcp_basic_ios_setstate(void) { }

/* basic_streambuf::sputc(char): returns the character written. */
void ss_imp_msvcp_streambuf_sputc(void)
{
    R[0] = (uint8_t)R[2];
}

/* basic_streambuf::sputn(const char *, streamsize): returns the count given. */
void ss_imp_msvcp_streambuf_sputn(void)
{
    R[0] = R[8];
}

/* basic_streambuf::sgetc / sbumpc / snextc / underflow / uflow / pbackfail: no character to read, so EOF. */
void ss_imp_msvcp_streambuf_sgetc(void)
{
    R[0] = SS_MSVCP_EOF;
}

void ss_imp_msvcp_streambuf_sbumpc(void)
{
    R[0] = SS_MSVCP_EOF;
}

void ss_imp_msvcp_streambuf_snextc(void)
{
    R[0] = SS_MSVCP_EOF;
}

void ss_imp_msvcp_streambuf_underflow(void)
{
    R[0] = SS_MSVCP_EOF;
}

void ss_imp_msvcp_streambuf_uflow(void)
{
    R[0] = SS_MSVCP_EOF;
}

void ss_imp_msvcp_streambuf_pbackfail(void)
{
    R[0] = SS_MSVCP_EOF;
}

/* basic_streambuf::xsgetn(char *, streamsize): no character to read, 0 read. */
void ss_imp_msvcp_streambuf_xsgetn(void)
{
    R[0] = 0;
}

/* basic_streambuf::xsputn(const char *, streamsize): the count given is written (discarded). */
void ss_imp_msvcp_streambuf_xsputn(void)
{
    R[0] = R[8];
}

/* basic_streambuf::overflow(int c): not_eof(c), the success value of the base class (EOF is the failure). */
void ss_imp_msvcp_streambuf_overflow(void)
{
    R[0] = ((uint32_t)R[2] == SS_MSVCP_EOF) ? 0 : (uint32_t)R[2];
}

/* basic_streambuf::showmanyc(): -1, the base class reports that no character is known to be available. */
void ss_imp_msvcp_streambuf_showmanyc(void)
{
    R[0] = UINT64_C(0xFFFFFFFFFFFFFFFF);
}

/* basic_streambuf::seekoff / seekpos: fpos(-1) goes in the caller's buffer (RDX), not in this (RCX). */
static void ss_msvcp_fpos_fail(void)
{
    uint64_t at = R[2];
    ss_st(at + SS_MSVCP_FPOS_OFF, 8, UINT64_MAX);
    ss_st(at + SS_MSVCP_FPOS_FILEPOS, 8, 0);
    ss_st(at + SS_MSVCP_FPOS_STATE, 8, 0);
    R[0] = at;
}

void ss_imp_msvcp_streambuf_seekoff(void)
{
    ss_msvcp_fpos_fail();
}

void ss_imp_msvcp_streambuf_seekpos(void)
{
    ss_msvcp_fpos_fail();
}

/* basic_streambuf::setbuf / sync / imbue: setbuf returns this, sync succeeds (0), imbue has no effect. */
void ss_imp_msvcp_streambuf_setbuf(void)
{
    R[0] = SS_MSVCP_SELF;
}

void ss_imp_msvcp_streambuf_sync(void)
{
    R[0] = 0;
}

void ss_imp_msvcp_streambuf_imbue(void) { }

/* basic_streambuf::_Lock / _Unlock: the lock of the stream's buffer. One thread, no lock to take. */
void ss_imp_msvcp_streambuf_lock(void) { }
void ss_imp_msvcp_streambuf_unlock(void) { }

/* basic_ostream: operator<< and put, write and flush return *this; a manipulator is applied to the discarded stream and is not run. */
void ss_imp_msvcp_ostream_shl_int(void)
{
    R[0] = SS_MSVCP_SELF;
}

void ss_imp_msvcp_ostream_shl_double(void)
{
    R[0] = SS_MSVCP_SELF;
}

void ss_imp_msvcp_ostream_shl_manip(void)
{
    R[0] = SS_MSVCP_SELF;
}

void ss_imp_msvcp_ostream_shl_iosbase_manip(void)
{
    R[0] = SS_MSVCP_SELF;
}

void ss_imp_msvcp_ostream_put(void)
{
    R[0] = SS_MSVCP_SELF;
}

void ss_imp_msvcp_ostream_flush(void)
{
    R[0] = SS_MSVCP_SELF;
}

void ss_imp_msvcp_ostream_osfx(void) { }

/* The virtual base destructor of basic_ostream (the ??_D name): nothing to destroy. */
void ss_imp_msvcp_ostream_vbase_dtor(void) { }

/* basic_istream::_Ipfx(bool): the sentry fails (no input), so the extraction stops at once. */
void ss_imp_msvcp_istream_ipfx(void)
{
    R[0] = 0;
}

/* std::locale::classic(): const locale &f(void), the reference to the fixed locale object (no locale data is behind it). */
void ss_imp_msvcp_locale_classic(void)
{
    R[0] = (uint64_t)(uintptr_t)ss_msvcp_locale_classic_obj;
}

/* std::_Syserror_map(int): const char *f(int). Every code maps to the text "unknown error" (the argument is not read: the discarded streams never report an error). */
void ss_imp_msvcp_syserror_map(void)
{
    R[0] = (uint64_t)(uintptr_t)ss_msvcp_syserror_text;
}

/* The pseudo-VA of the _Pfun row (ship6-imports.txt, msvcp140.dll _Smanip_Pfun): the entry that the generator emits for it in ss_resp_table, which a guest call reaches
 * through ss_dispatch. The row is always there in an engine build (ss.args gives --extra-imports); without it the stop names the missing row. */
static uint64_t ss_msvcp_pfun_va(void)
{
    if (ss_resp_table != NULL)
        for (uint64_t i = 0; i < ss_resp_count; i++)
            if (strcmp(ss_resp_table[i].dll, "msvcp140.dll") == 0 && strcmp(ss_resp_table[i].name, "_Smanip_Pfun") == 0) return ss_resp_table[i].va;
    ss_stop("_Smanip", "the response table has no row for the _Smanip function (ship6-imports.txt)");
}

/* The _Pfun of a _Smanip: the guest's operator<< calls it with the discarded stream and the argument, so the manipulator is applied to nothing. */
void ss_imp_msvcp_smanip_pfun(void) { }

/* std::setw(long long) and std::setprecision(long long): _Smanip<long long> f(long long), the result through the hidden pointer (RCX), the argument in RDX.
 * The function pointer is the pseudo-VA of the _Pfun row: the guest's operator<< (<iomanip>) calls it, so it must be callable, not 0. */
static void ss_msvcp_smanip(void)
{
    uint64_t at = R[1];
    ss_st(at + SS_MSVCP_SMANIP_FN, 8, ss_msvcp_pfun_va());
    ss_st(at + SS_MSVCP_SMANIP_ARG, 8, R[2]);
    R[0] = at;
}

void ss_imp_msvcp_setw(void)
{
    ss_msvcp_smanip();
}

void ss_imp_msvcp_setprecision(void)
{
    ss_msvcp_smanip();
}
