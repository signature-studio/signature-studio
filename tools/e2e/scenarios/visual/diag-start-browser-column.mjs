// Measure the first column of the start golden's full-screen grid without judging the difference.
import fs from 'node:fs';
import path from 'node:path';
import { picture } from '../../lib/common.mjs';
import { defineScenario } from '../../lib/scenario.mjs';
import { CELLS, CELL_LIMIT, GOLDEN_DIR, cellsOf, currentDpr, ensure } from '../../lib/visual.mjs';

const COLUMN_WIDTH = 240;
const UNKNOWN = '確認できない';

function compareColumn(pic, golden) {
  const current = Buffer.from(cellsOf(pic, { x: 0, y: 0, w: pic.w, h: pic.h }), 'hex');
  const changed = [];
  const counts = new Map();
  for (let row = 0; row < CELLS; row++) {
    const offset = row * CELLS * 3;
    const rgb = Array.from(current.subarray(offset, offset + 3));
    const goldenRgb = Array.from(golden.subarray(offset, offset + 3));
    if (!rgb.some((channel, i) => Math.abs(channel - goldenRgb[i]) > CELL_LIMIT)) continue;
    changed.push({ row, rgb, goldenRgb });
    const key = rgb.join(',');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const topRgb = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([rgb, count]) => ({ rgb: rgb.split(',').map(Number), count }));
  return { changed, topRgb };
}

const areaStderr = (guest) => guest.ev(`window.__app.engineLog().filter((line) => line.startsWith('[err] fle: webview2 area:'))`)
  .catch(() => []);

function stderrNotes(lines) {
  const fills = [...new Set(lines)].map((line) => {
    const pixels = /fle: webview2 area: (\d+) pixels/.exec(line)?.[1];
    return { pixels: pixels === undefined ? UNKNOWN : Number(pixels), line };
  });
  // The area log names the desk colour but does not print its channels. FillRect does not log the Browser brush RGB.
  return [
    `webview2 area stderr: ${fills.length ? JSON.stringify(fills) : `画素数・色: ${UNKNOWN}`}; 数値 RGB: ${UNKNOWN}`,
    `TEdgeBrowser FillRect stderr RGB: ${UNKNOWN}`,
  ];
}

export default defineScenario({
  id: 'visual/diag-start-browser-column',
  covers: [],
  displays: ['4k-dpr1'],
  expectFail: null,
  async run(ctx) {
    const { guest } = ctx;
    const startupLines = await areaStderr(guest);
    const did = await ensure(ctx);
    const pic = await picture(guest);
    const key = `picture@dpr${await currentDpr(guest)}`;
    const notes = [...did.map((d) => `set ${d}`), ...stderrNotes([...startupLines, ...await areaStderr(guest)])];
    const row = fs.readFileSync(path.join(GOLDEN_DIR, 'start.cells.tsv'), 'utf8').split('\n')
      .find((line) => line.startsWith(`${key}\t`));
    const hex = row?.split('\t')[1] ?? '';
    if (hex.length !== CELLS * CELLS * 6 || !/^[0-9a-f]+$/i.test(hex)) {
      return { ok: false, notes: [...notes, `start golden ${key}: missing or invalid cell signature`] };
    }
    if (pic.w !== COLUMN_WIDTH * CELLS || pic.h < CELLS) {
      return { ok: false, notes: [...notes, `picture ${pic.w}x${pic.h}: cannot compare x=[0, ${COLUMN_WIDTH}) as the first golden column`] };
    }
    const { changed, topRgb } = compareColumn(pic, Buffer.from(hex, 'hex'));
    notes.push(`start golden ${key}, x=[0, ${COLUMN_WIDTH}): ${changed.length}/${CELLS} cells (${(100 * changed.length / CELLS).toFixed(2)} % of column)`);
    notes.push(`top 5 changed cell RGB (cell means): ${JSON.stringify(topRgb)}`);
    notes.push(`changed cells and golden RGB (cell means): ${JSON.stringify(changed)}`);
    return { ok: true, notes };
  },
});
