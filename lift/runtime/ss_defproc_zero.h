/* decision 0222: the table was first generated from tables/defwindowproc-messages.tsv (Microsoft Learn: desktop-src/DIR/wm-NAME.md of MicrosoftDocs/win32, retrieved 2026-11-04) by lift/out-win2/tools/mk-defproc-table.py.
 * Neither the TSV nor the script is in this tree (L-008), so the table is maintained by hand.
 * The messages below are the ones whose Learn page names no default processing of DefWindowProc (class C: the page does not mention DefWindowProc at all; class B: it only tells the application to pass the message on). DefWindowProc then has
 * nothing to do for them and returns 0 (Learn DefWindowProc: "The return value is the result of the message processing and depends on the message"; Wine 10.0's default_window_proc answers 0 for every message it has no case for).
 * Messages whose page DOES describe a default (class A) and that are not implemented stay a named stop.
 * Sorted ascending: ss_win.c binary-searches the table, so a row added by hand goes to its sorted place, and ss_defproc_zero_n must be the number of rows.
 * Hand edits: 0x0304 (WM_UNDO, Learn Controls/wm-undo.md: "sends a WM_UNDO message to an edit control"; no DefWindowProc) is class C like WM_CUT..WM_CLEAR and was missing from the generated list: added by hand (Issue #1529).
 * 0x001A is listed twice: WM_WININICHANGE and WM_SETTINGCHANGE have the same value, and the duplicate row does not change the search result. */
static const uint16_t ss_defproc_zero[] = {
    0x0000, 0x0012, 0x001A, 0x001A, 0x001C, 0x0023, 0x0024, 0x0028, 0x0032, 0x0033, 0x0037, 0x0041, 0x004B, 0x0050, 0x0054, 0x007C, 0x007D, 0x00FF,
    0x0110, 0x0111, 0x0113, 0x0116, 0x0117, 0x011F, 0x0120, 0x0121, 0x0122, 0x0123, 0x0124, 0x0125, 0x0126, 0x0127, 0x0129, 0x020B, 0x020C, 0x020D,
    0x0213, 0x0214, 0x0220, 0x0221, 0x0222, 0x0223, 0x0224, 0x0225, 0x0226, 0x0227, 0x0228, 0x0229, 0x0230, 0x0234, 0x0241, 0x0242, 0x0243, 0x0245,
    0x0246, 0x0247, 0x0249, 0x024A, 0x024B, 0x024C, 0x024D, 0x024E, 0x024F, 0x0251, 0x0252, 0x0253, 0x02A0, 0x02E0, 0x0300, 0x0301, 0x0302, 0x0303,
    0x0304, 0x0305, 0x0306, 0x0307, 0x0308, 0x0309, 0x030A, 0x030B, 0x030C, 0x030D, 0x030E, 0x0312, 0x031A, 0x031D, 0x033F,
};
static const unsigned ss_defproc_zero_n = 87;
