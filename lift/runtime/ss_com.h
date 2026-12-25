/* HRESULT values shared by ss_oleaut.c and ss_ole.c (docs/decisions/0037-apis-oleaut-ole.md). Every value is the
 * one printed on a Microsoft Learn page: S_OK, E_INVALIDARG, E_OUTOFMEMORY, E_UNEXPECTED (Common HRESULT Values),
 * S_FALSE (Error Handling in COM), the DISP_E_* values (COM Error Codes, Dispatch), RPC_E_CHANGED_MODE (COM Error
 * Codes, RPC), CO_E_CLASSSTRING and REGDB_E_CLASSNOTREG (COM Error Codes, Generic). NOERROR, which two pages name as
 * a return code, is S_OK (0). */
#ifndef SS_COM_H
#define SS_COM_H

#define SS_HR_S_OK                 0x00000000u
#define SS_HR_S_FALSE              0x00000001u
#define SS_HR_E_UNEXPECTED         0x8000FFFFu
#define SS_HR_E_INVALIDARG         0x80070057u
#define SS_HR_E_OUTOFMEMORY        0x8007000Eu
#define SS_HR_RPC_E_CHANGED_MODE   0x80010106u
#define SS_HR_CO_E_CLASSSTRING     0x800401F3u
#define SS_HR_REGDB_E_READREGDB    0x80040150u
#define SS_HR_REGDB_E_CLASSNOTREG  0x80040154u
#define SS_HR_DISP_E_TYPEMISMATCH  0x80020005u
#define SS_HR_DISP_E_BADVARTYPE    0x80020008u
#define SS_HR_DISP_E_OVERFLOW      0x8002000Au
#define SS_HR_DISP_E_BADINDEX      0x8002000Bu
#define SS_HR_DISP_E_ARRAYISLOCKED 0x8002000Du

#endif
