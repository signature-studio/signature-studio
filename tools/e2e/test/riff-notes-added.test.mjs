import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { coveringRows, neutralPark, pressPoint, settledRun } from '../scenarios/regression/r22-riff-notes-added.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

const row = (lid, cls, x, y, w, h, extra = {}) => ({ lid, cls, text: '', child: false, parent: null, vis: true, ax: x, ay: y, w, h, ...extra });

test('riff-notes-added: neutralPark is off the avoided rectangles and keeps to the guest', () => {
  const gw = 3840, gh = 2160;
  const p = neutralPark(gw, gh, [{ x: 0, y: 0, w: 100, h: 100 }]);
  assert.deepEqual(p, { x: gw - 2, y: gh - 2 });
  const q = neutralPark(gw, gh, [{ x: gw - 10, y: gh - 10, w: 20, h: 20 }]);
  assert.deepEqual(q, { x: 1, y: gh - 2 });
  const blocked = [{ x: 0, y: 0, w: gw, h: gh }];
  assert.deepEqual(neutralPark(gw, gh, blocked), { x: gw - 2, y: gh - 2 });
  for (const avoid of [[], [{ x: 3000, y: 1900, w: 800, h: 250 }]]) {
    const pt = neutralPark(gw, gh, avoid);
    assert.ok(pt.x >= 0 && pt.x < gw && pt.y >= 0 && pt.y < gh);
    assert.ok(!avoid.some((a) => pt.x >= a.x && pt.x < a.x + a.w && pt.y >= a.y && pt.y < a.y + a.h));
  }
});

test('riff-notes-added: settledRun needs the last RIFF_STILL_READS comparisons to be equal', () => {
  assert.equal(settledRun([]), false);
  assert.equal(settledRun([false]), false);
  assert.equal(settledRun([false, true]), false);
  assert.equal(settledRun([false, true, true]), true);
  assert.equal(settledRun([true, false, true, true]), true);
  assert.equal(settledRun([true, true, false]), false);
  assert.equal(settledRun([true, true, true], 3), true);
});

test('riff-notes-added: pressPoint places Accept and the close box inside the settled rectangle', () => {
  const r = { x: 1200, y: 400, w: 500, h: 400 };
  const acc = pressPoint(r, true), can = pressPoint(r, false);
  assert.ok(Math.abs(acc.x - (1200 + 0.958 * 500)) < 1e-9 && Math.abs(acc.y - (400 + 0.953 * 400)) < 1e-9);
  assert.ok(Math.abs(can.x - (1200 + 0.955 * 500)) < 1e-9 && Math.abs(can.y - (400 + 0.03 * 400)) < 1e-9);
  for (const p of [acc, can]) assert.ok(p.x > r.x && p.x < r.x + r.w && p.y > r.y && p.y < r.y + r.h);
});

test('riff-notes-added: coveringRows finds only the visible top-level windows over the grid that are not the Piano roll, the riff window or the chrome', () => {
  const main = row(1, 'TFruityLoopsMainForm', 0, 0, 3840, 2160);
  const pr = row(5, 'TEventEditForm', 100, 100, 974, 779, { text: 'Piano roll' });
  const prChild = { ...row(6, 'TPRScroll', 110, 110, 40, 40), child: true, parent: 5 };
  const riff = row(7, 'TPRScoreCreatorForm', 300, 300, 500, 500, { text: 'Piano roll - riff machine' });
  const menu = row(8, 'TQuickPopupMenuWindow', 150, 150, 200, 200);
  const hidden = { ...row(10, 'TBrowserForm', 150, 150, 200, 200), vis: false };
  const other = row(9, 'TMixerForm', 50, 50, 200, 200);
  const away = row(11, 'TSettingsForm', 2000, 1500, 300, 300);
  const rows = [main, pr, prChild, riff, menu, hidden, other, away];
  const grid = { x: 130, y: 200, w: 900, h: 650 };
  assert.deepEqual(coveringRows(rows, pr, grid, 7).map((w) => w.lid), [9]);
  assert.deepEqual(coveringRows(rows, pr, grid, null).map((w) => w.lid), [7, 9]);
  assert.deepEqual(coveringRows([main, pr], pr, grid), []);
});

test('riff-notes-added: r22 keeps the judgment and adds the r15 TOOLS contract, the drawn wait, the neutral park and the front check', () => {
  const src = fs.readFileSync(path.join(here, '..', 'scenarios/regression/r22-riff-notes-added.mjs'), 'utf8');

  // the judgment is unchanged: the threshold, no mark, the engine state
  assert.match(src, /const RIFF_MIN_CHANGED = 5000;/);
  assert.match(src, /expectFail: null,/);
  assert.ok(!src.includes('expectStop'));
  assert.ok(!src.includes('expectFail: \'#'));
  assert.match(src, /const ok = cancel\.opened && cancel\.pressed && cancel\.gone && cancel\.changed < RIFF_MIN_CHANGED/);
  assert.match(src, /&& accept\.opened && accept\.pressed && accept\.gone && accept\.changed >= RIFF_MIN_CHANGED && state === 'engine-idle';/);

  // the r15 TOOLS contract: the popups dismissed before each attempt, a 300 ms settle, the menu checked before ArrowDown, and the diagnostics recorded
  assert.match(src, /import \{ dismissPopups, formatRiffFailureDetail \} from '\.\/r15-riff-machine-open\.mjs';/);
  const dismissPos = src.indexOf('const clear = await dismissPopups(guest, { forceEscape: attempt > 1 });');
  const openPos = src.indexOf('const pop = await openMenuLabel(guest, TOOLS_LABEL.fx, TOOLS_LABEL.fy);');
  const settledPos = src.indexOf('const settled = ');
  const downPos = src.indexOf("await guest.key('ArrowDown'");
  assert.ok(dismissPos > 0 && openPos > dismissPos && settledPos > openPos && downPos > settledPos);
  assert.ok(src.indexOf('await sleep(300);', openPos) < settledPos);
  assert.ok((src.match(/formatRiffFailureDetail\(/g) || []).length >= 4);
  assert.ok(!/if \(!clear\.cleared\) \{?\s*break;/.test(src), 'a popup that stays must be recorded, not left silently');

  // the press of the riff window's place waits for the settled drawing, and is made only when it is drawn
  const drawnPos = src.indexOf('const drawn = await riffDrawn(guest, riff);');
  const gatePos = src.indexOf('if (!drawn.drawn) {', drawnPos);
  const pressPos = src.indexOf('await guest.click(at.x, at.y);');
  assert.ok(drawnPos > 0 && gatePos > drawnPos && pressPos > gatePos);
  assert.match(src, /const at = pressPoint\(drawn\.rect, accept\);/);
  assert.ok(!/await guest\.click\(riff\.ax/.test(src), 'the press is placed on the settled rectangle, not the row read before the wait');
  assert.match(src, /const idle = \(diag, still\)/);
  assert.match(src, /settledRun\(same\) && state === 'engine-idle'/);

  // the pointer rests off the TOOLS label and off the grid, and the Accept run reuses the Cancel run's picture
  assert.match(src, /neutralPark\(g\.gw, g\.gh, \[area, \{ x: label\.x - 20/);
  assert.match(src, /riffOnce\(guest, ctx, true, cancel\.after \?\? null\)/);

  // the Piano roll is raised before the grid is read after the close
  assert.ok(src.indexOf('await frontPianoRoll(guest, ctx, riff.lid);') < src.indexOf('const after = await settledPicture(guest, area);', pressPos));
});
