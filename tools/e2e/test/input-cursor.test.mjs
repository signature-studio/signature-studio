// Unit tests for tools/e2e/lib/input.mjs cursor helpers (#2301, L-061, L-103):
// - edgeCursorMatches / cursorEdges: accept authentic FL Studio CreateIconIndirect cursors distinct from the window interior
//   and exact CSS sizing cursors, while rejecting look-alike / unchanged interior pictures and covered/unmeasured interiors.
// - fieldChoseIbeam / cursorText: verify TNameEditForm > TQuickEdit WM_SETCURSOR IDC_IBEAM (32513) trace + post-Escape exposure.
// - dead-code removal: verify unused WS_THICKFRAME / sizableWindows exports were removed.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as Input from '../lib/input.mjs';

const { cursorEdges, cursorText, edgeCursorMatches, fieldChoseIbeam } = Input;

const PIXEL_1X1_B64 = Buffer.from([30, 30, 30, 255]).toString('base64');
const PIC_ARROW = 'image-set(url("data:image/png;base64,ARROW") 1x) 0 0, default';
const PIC_NS = 'image-set(url("data:image/png;base64,SIZENS") 1x) 8 19, default';
const PIC_EW = 'image-set(url("data:image/png;base64,SIZEWE") 1x) 19 8, default';
const PIC_PLAYLIST = 'image-set(url("data:image/png;base64,PENCIL") 1x) 4 4, default';
const PIC_META = { width: 48, height: 48, hotX: 8, hotY: 19, css: '', source: 'made by CreateIconIndirect' };

function makePage(getCursor, pending = 0) {
  return {
    async evaluate(fn) {
      const src = String(fn);
      if (src.includes("getElementById('desktop')")) return getCursor();
      if (src.includes('window.__app.cursor')) {
        const css = getCursor();
        return {
          css,
          why: css.startsWith('image-set(') ? 'made by CreateIconIndirect' : `standard ${css}`,
          picture: css.startsWith('image-set(') ? { ...PIC_META, css } : null,
        };
      }
      if (src.includes('window.__app.latency.pending')) return pending;
      throw new Error(`unexpected page.evaluate: ${src}`);
    },
  };
}

test('L-103: dead WS_THICKFRAME constants and sizableWindows helper are removed from lib/input.mjs', () => {
  assert.equal('sizableWindows' in Input, false);
  assert.equal('WS_THICKFRAME' in Input, false);
  assert.equal('WS_MAXIMIZE' in Input, false);
  assert.equal('WS_MINIMIZE' in Input, false);
});

test('edgeCursorMatches enforces L-061: exact CSS or guest picture distinct from interior cursor', () => {
  // Exact standard CSS sizing cursor matches regardless of interior cursor
  assert.equal(edgeCursorMatches('N', 'ns-resize', null, 'default'), true);
  assert.equal(edgeCursorMatches('S', 'ns-resize', null, 'default'), true);
  assert.equal(edgeCursorMatches('E', 'ew-resize', null, 'default'), true);
  assert.equal(edgeCursorMatches('NE', 'nesw-resize', null, 'default'), true);
  assert.equal(edgeCursorMatches('NW', 'nwse-resize', null, 'default'), true);

  // Wrong CSS sizing axis or non-sizing CSS cursor fails closed
  assert.equal(edgeCursorMatches('N', 'ew-resize', null, 'default'), false);
  assert.equal(edgeCursorMatches('N', 'default', null, 'default'), false);
  assert.equal(edgeCursorMatches('NE', 'text', null, 'default'), false);

  // Authentic CreateIconIndirect picture distinct from interior passes
  assert.equal(edgeCursorMatches('N', PIC_NS, PIC_META, 'default'), true);
  assert.equal(edgeCursorMatches('N', PIC_NS, PIC_META, PIC_ARROW), true);

  // L-061: picture identical to the window interior cursor MUST fail closed
  assert.equal(edgeCursorMatches('N', PIC_ARROW, PIC_META, PIC_ARROW), false);

  // Missing picture metadata or unmeasured/covered interior fails closed for picture cursors
  assert.equal(edgeCursorMatches('N', PIC_NS, null, 'default'), false);
  assert.equal(edgeCursorMatches('N', PIC_NS, PIC_META, null), false);
  assert.equal(edgeCursorMatches('N', PIC_NS, PIC_META, ''), false);
});

test('fieldChoseIbeam verifies final SetCursor(IDC_IBEAM = 32513) inside TQuickEdit WM_SETCURSOR span', () => {
  const hwnd = '0x7f99032c';
  const lid = 203;
  const okLines = [
    `[err] wndproc: in input ${hwnd} lid=${lid} cls="TQuickEdit" style=0x54000000 ex=0x0 parent=0x7f990300 WM_SETCURSOR wp=${hwnd} lp=0x2000001`,
    '[err] window-api: SetCursor 0x7f800008 idc=32513 prev=0x7fba04e0',
    `[err] wndproc: out input ${hwnd} lid=${lid} cls="TQuickEdit" style=0x54000000 ex=0x0 parent=0x7f990300 WM_SETCURSOR wp=${hwnd} lp=0x2000001 ret=0x1`,
  ];
  assert.equal(fieldChoseIbeam(okLines, hwnd, lid), true);

  // Overwritten by arrow (32512) before WM_SETCURSOR returns -> false
  const overwritten = [
    okLines[0],
    okLines[1],
    '[err] window-api: SetCursor 0x7f800004 idc=32512 prev=0x7f800008',
    okLines[2],
  ];
  assert.equal(fieldChoseIbeam(overwritten, hwnd, lid), false);

  // SetCursor outside TQuickEdit WM_SETCURSOR span -> false
  const outside = ['[err] window-api: SetCursor 0x7f800008 idc=32513 prev=0x7fba04e0', okLines[0], okLines[2]];
  assert.equal(fieldChoseIbeam(outside, hwnd, lid), false);

  // Different class or unclosed span or zero hwnd -> false
  assert.equal(
    fieldChoseIbeam(
      okLines.map((l) => l.replace('TQuickEdit', 'TEventEditForm')),
      hwnd,
      lid,
    ),
    false,
  );
  assert.equal(fieldChoseIbeam([okLines[0], okLines[1]], hwnd, lid), false);
  assert.equal(fieldChoseIbeam(okLines, '0x0', lid), false);
  assert.equal(fieldChoseIbeam(okLines, null, lid), false);
});

test('cursorEdges accepts distinct CreateIconIndirect cursors on TMIDIForm and rejects interior-picture substitution (L-061)', async () => {
  const baseTable = 'lid 14 at (0, 0) 3840x2160 style 0x94030000 class "TFruityLoopsMainForm" title "FL Studio 2026"';
  const withSettings = `${baseTable}\nlid 22 at (1000, 100) 600x800 style 0x94000000 class "TMIDIForm" title "Settings - MIDI"`;

  async function runCase(cursorAtPoint, dirs) {
    let settingsOpen = true;
    let cur = 'default';
    const guest = {
      dumpRetries: 0,
      async ev(expr) {
        const win = settingsOpen ? withSettings : baseTable;
        if (expr.includes('deskDumpBase64(false).then')) return win;
        if (expr.includes('deskDumpBase64(false)')) return { windows: win, base64: PIXEL_1X1_B64, width: 1, height: 1 };
        throw new Error(`unexpected guest.ev: ${expr}`);
      },
      async pointAt(x, y) {
        return { x, y };
      },
      async move(p) {
        cur = cursorAtPoint(p.x, p.y);
      },
      async focusDesktop() {},
      async escape() {
        settingsOpen = false;
      },
      async state() {
        return { state: 'engine-idle' };
      },
    };
    return cursorEdges({ guest, page: makePage(() => cur) }, dirs);
  }

  // Case 1: Authentic FL Studio CreateIconIndirect vertical/horizontal cursors distinct from interior ('default')
  const authentic = await runCase(
    (x, y) => {
      if (y === 102 || y === 897) return PIC_NS;
      if (x === 1002 || x === 1597) return PIC_EW;
      return 'default';
    },
    ['N', 'S'],
  );
  assert.equal(authentic.ok, true, `authentic N/S picture cursors must pass: ${authentic.notes.join(' | ')}`);
  assert.match(authentic.notes[0], /interior default at 1300,500/);

  // Case 2 (L-061 negative): N/S show the SAME guest picture as the window interior -> must fail closed
  const fakeSameAsInterior = await runCase(
    (x) => {
      if (x === 1597) return PIC_EW;
      return PIC_ARROW;
    },
    ['N', 'S'],
  );
  assert.equal(fakeSameAsInterior.ok, false, 'unchanged interior picture cursor at N/S must fail L-061');
  assert.equal(fakeSameAsInterior.results.find((r) => r.dir === 'N')?.match, false);
  assert.equal(fakeSameAsInterior.results.find((r) => r.dir === 'S')?.match, false);

  // Case 3 (diagonal duplicate): NE/SW share N's picture -> diagOk fails
  const diagDup = await runCase(
    (x, y) => {
      if (y === 102 || y === 897) return PIC_NS;
      if (x === 1002 || x === 1597) return PIC_EW;
      return 'default';
    },
    ['NE', 'SW'],
  );
  assert.equal(diagDup.ok, false, 'diagonals duplicating N picture must fail');
});

test('cursorText verifies TNameEditForm > TQuickEdit IDC_IBEAM trace and post-Escape exposure, and fails when underlying window intercepts', async () => {
  const baseTable = [
    'lid 14 at (0, 0) 3840x2160 style 0x94030000 class "TFruityLoopsMainForm" title "FL Studio 2026"',
    'child lid 40 parent lid 14 at (100, 100) 600x400 vis 1 class "TStepSeqForm" text "Channel rack"',
  ].join('\n');
  const renameTable = [
    baseTable,
    'lid 200 at (1200, 500) 260x60 style 0x94000000 class "TNameEditForm" title "Rename"',
    'child lid 203 parent lid 200 at (10, 10) 200x30 vis 1 class "TQuickEdit" text "Kick"',
  ].join('\n');

  async function runTextCase({ fieldIntercepted }) {
    let renameOpen = false;
    let traceEnabled = false;
    let cur = 'default';
    const log = [];
    const guest = {
      dumpRetries: 0,
      async ev(expr) {
        const win = renameOpen ? renameTable : baseTable;
        if (expr.includes('deskDumpBase64(false).then')) return win;
        if (expr.includes('windowApiTrace(true)')) {
          traceEnabled = true;
          return true;
        }
        if (expr.includes('windowApiTrace(false)')) {
          traceEnabled = false;
          return true;
        }
        if (expr === 'window.__app.engineCount()') return log.length;
        const m = /engineLogSince\((\d+)\)/.exec(expr);
        if (m) return { lines: log.slice(Number(m[1])), lost: 0 };
        throw new Error(`unexpected guest.ev: ${expr}`);
      },
      async focusDesktop() {},
      async key(code) {
        if (code === 'F2') renameOpen = true;
      },
      async escape() {
        renameOpen = false;
      },
      async pointAt(x, y) {
        return { x, y };
      },
      async move(p) {
        if (!traceEnabled) return;
        if (renameOpen && !fieldIntercepted) {
          cur = 'text';
          log.push(
            `[err] hit: move btn=-1 first=0x7f99032c final=0x7f99032c ht=1 captured=0 ptr=${p.x},${p.y}`,
            '[err] wndproc: in input 0x7f99032c lid=203 cls="TQuickEdit" style=0x54000000 ex=0x0 parent=0x7f990300 WM_SETCURSOR wp=0x7f99032c lp=0x2000001',
            '[err] window-api: SetCursor 0x7f800008 idc=32513 prev=0x7fba04e0',
            '[err] wndproc: out input 0x7f99032c lid=203 cls="TQuickEdit" style=0x54000000 ex=0x0 parent=0x7f990300 WM_SETCURSOR wp=0x7f99032c lp=0x2000001 ret=0x1',
          );
        } else {
          cur = PIC_PLAYLIST;
          log.push(`[err] hit: move btn=-1 first=0x7f9900a8 final=0x7f9900a8 ht=1 captured=0 ptr=${p.x},${p.y}`);
        }
      },
      async state() {
        return { state: 'engine-idle' };
      },
    };
    const res = await cursorText({ guest, page: makePage(() => cur) });
    return { res, traceEnabled, renameOpen };
  }

  const pass = await runTextCase({ fieldIntercepted: false });
  assert.equal(pass.res.ok, true, `valid IDC_IBEAM + post-Escape exposure must pass: ${pass.res.notes.join(' | ')}`);
  assert.equal(pass.traceEnabled, false, 'windowApiTrace must be disabled in finally');
  assert.equal(pass.renameOpen, false, 'rename window must be closed');

  const intercepted = await runTextCase({ fieldIntercepted: true });
  assert.equal(intercepted.res.ok, false, 'underlying window intercepting rename field must fail');
  assert.equal(intercepted.traceEnabled, false, 'windowApiTrace must be disabled on failure too');
  assert.equal(intercepted.renameOpen, false, 'rename window must be closed on failure too');
});
