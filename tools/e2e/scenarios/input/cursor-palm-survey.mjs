// input/cursor-palm-survey (Issue #2462): a survey, not a check. The upper band of the Piano roll and of the Playlist is pressed at even points from the left
// (the right end's buttons are left out). After each press the window's picture is compared, and the cursor on the grid is read: its CSS name, or the picture's
// size and hot spot. The PNG of each distinct picture is written to .tmp-e2e-cursor-palm/ for the worker to look at (the notes carry no picture data).
// Then the Draw tool is pressed again (D) and the windows the survey opened are closed. ok is true when the survey runs to its end.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { defineScenario } from '../../lib/scenario.mjs';
import * as I from '../../lib/input.mjs';
import { windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';

const COLS = 8;
const ROWS = [32, 48];
const LEFT = 12;
const RIGHT_OUT = 120;
const DIR = '.tmp-e2e-cursor-palm';
const PNG_URL = /url\("data:image\/png;base64,([A-Za-z0-9+/=]+)"\)/;
// the grid's points in turn (fractions of the window): the first one the Piano roll does not cover (it lies over the Playlist's centre)
const GRID_AT = [[0.5, 0.5], [0.3, 0.6], [0.7, 0.6], [0.5, 0.92], [0.25, 0.92], [0.75, 0.92]];

const sha8 = (s) => createHash('sha1').update(s).digest('hex').slice(0, 8);
const isPlaylist = (x) => x.cls === 'TEventEditForm' && x.vis !== false && !/Piano roll/.test(x.label ?? '');
const winOf = async (guest, pick) => I.findWin(await windowTable(guest), pick);
const restPoint = (r) => ({ x: r.x + Math.floor(r.w * 0.02), y: r.y + Math.floor(r.h * 0.97) });

async function restPointer(guest, r) {
  const p = restPoint(r);
  await guest.move(await guest.pointAt(p.x, p.y));
}

async function gridPoint(guest, w) {
  const cover = I.windowsOf(await windowTable(guest)).filter((o) => o.lid !== w.lid && o.vis !== false && o.rect && I.isPianoRoll(o));
  for (const [fx, fy] of GRID_AT) {
    const p = { x: w.rect.x + Math.floor(w.rect.w * fx), y: w.rect.y + Math.floor(w.rect.h * fy) };
    if (!cover.some((o) => p.x >= o.rect.x && p.y >= o.rect.y && p.x < o.rect.x + o.rect.w && p.y < o.rect.y + o.rect.h)) return p;
  }
  return { x: w.rect.x + Math.floor(w.rect.w / 2), y: w.rect.y + Math.floor(w.rect.h / 2) };
}

/** the cursor on the grid at a point: the CSS name, or the picture's id, size and hot spot; a new picture's PNG goes to DIR */
async function gridCursor({ guest, page, repo }, p, saved) {
  const css = await I.cursorAt(guest, page, p.x, p.y, 3000);
  if (!css.startsWith('image-set(')) return { key: css, text: `CSS name "${css}"`, isPicture: false };
  const key = sha8(css);
  const pic = (await I.appCursor(page)).picture;
  if (!saved.has(key)) {
    const m = PNG_URL.exec(css);
    if (m) {
      const dir = path.join(repo, DIR);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${key}.png`), Buffer.from(m[1], 'base64'));
    }
    saved.set(key, pic ? `${pic.width}x${pic.height} px, hot spot ${pic.hotX},${pic.hotY}` : 'no picture record');
  }
  return { key, text: `image-set picture ${pic ? `${pic.width}x${pic.height} px, hot spot ${pic.hotX},${pic.hotY}` : '(no picture record)'}, id ${key}`, isPicture: true };
}

export default defineScenario({
  id: 'input/cursor-palm-survey',
  covers: [],
  displays: ['4k-dpr1'],
  async run(ctx) {
    const { guest, page } = ctx;
    const saved = new Map();
    const results = [];
    const notes = [];
    const base = I.lidsOf(await windowTable(guest));
    const windows = [
      { name: 'Piano roll', pick: I.isPianoRoll, show: () => I.ensurePianoRoll(guest) },
      { name: 'Playlist', pick: isPlaylist, show: () => I.ensurePlaylist(guest) },
    ];
    for (const w of windows) {
      const shown = await w.show();
      const w0 = shown ? await winOf(guest, w.pick) : null;
      if (!w0) {
        await I.closeFresh(guest, base);
        return { ok: false, engineState: await I.stateOf(guest), notes: [...notes, `${w.name}: not shown`] };
      }
      const g0 = await gridPoint(guest, w0);
      const before = await gridCursor(ctx, g0, saved);
      notes.push(`${w.name} before the survey: ${w0.rect.w}x${w0.rect.h} at ${w0.rect.x},${w0.rect.y}; the grid's cursor at ${g0.x},${g0.y}: ${before.text}`);
      const total = COLS * ROWS.length;
      let n = 0;
      for (const dy of ROWS) {
        for (let i = 0; i < COLS; i++) {
          n++;
          const cur = await winOf(guest, w.pick);
          if (!cur) { notes.push(`${w.name}: the window is gone before press ${n}/${total}`); break; }
          const r = cur.rect;
          await restPointer(guest, r);
          await sleep(200);
          const pre = await I.pictureSettled(guest, r);
          const lids = I.lidsOf(await windowTable(guest));
          const x = r.x + LEFT + Math.round((i * (r.w - LEFT - RIGHT_OUT)) / (COLS - 1));
          const y = r.y + dy;
          await I.press(guest, x, y);
          await I.settle(page, 8000);
          await sleep(300);
          await restPointer(guest, r);
          const post = await I.pictureSettled(guest, r);
          const opened = I.freshShown(await windowTable(guest), lids);
          const left = opened.length > 0 ? await I.closeFresh(guest, lids) : [];
          const grid = await gridCursor(ctx, await gridPoint(guest, (await winOf(guest, w.pick)) ?? cur), saved);
          const changed = pre !== post;
          const openedNote = opened.length > 0 ? ` (${opened.map((o) => o.cls).join(', ')}; shown after Escape ${left.length})` : '';
          notes.push(`${w.name} press ${n}/${total} at ${x},${y} (${dy} px below the top of the window): the window's picture ${changed ? 'changed' : 'unchanged'}; windows opened ${opened.length}${openedNote}; the grid's cursor ${grid.text}`);
          results.push({ window: w.name, x, y, changed, opened: opened.length, cursor: grid.key });
        }
      }
      await guest.focusDesktop();
      await guest.key('KeyD', 'd', 0x44);
      await sleep(500);
      const w1 = await winOf(guest, w.pick);
      const back = w1 ? await gridCursor(ctx, await gridPoint(guest, w1), saved) : null;
      notes.push(`${w.name} after D (Draw, the tool before the survey): the grid's cursor ${back ? back.text : 'not shown'}; the same as before the survey ${back?.key === before.key}`);
    }
    const left = await I.closeFresh(guest, base);
    notes.push(`the windows the survey opened closed: ${left.length === 0}`);
    notes.push(`distinct cursor pictures ${saved.size} (PNG in ${DIR}/): ${[...saved].map(([k, v]) => `${k} ${v}`).join('; ') || 'none'}`);
    return { ok: true, engineState: await I.stateOf(guest), notes, results };
  },
});
