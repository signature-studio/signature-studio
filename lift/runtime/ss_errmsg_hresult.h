/* Checked-in table (decision 0129, S-errmsg-hresult-learn-text): the HRESULTs that the guest has asked FormatMessageW(FROM_SYSTEM) about, with the names and texts that Microsoft Learn 'COM Error Codes (Generic)' gives.
 * No generator is in this tree (tools/gen_errmsg_hresult.py is not there; L-008), so a new row is added by hand from the page. A reading: that FormatMessage returns these texts on a real Windows is NOT measured. */
static const struct { uint32_t code; const char *name; const char *text; } ss_errmsg_hresult[] = {
    { 0x80040154u, "REGDB_E_CLASSNOTREG", "Class not registered" },
};
