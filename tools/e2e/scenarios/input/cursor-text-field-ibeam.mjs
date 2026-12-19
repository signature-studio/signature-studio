// input/cursor-text-field-ibeam: the pointer over the channel name box (a text field) shows the I-beam (cursor text).
import { defineScenario } from '../../lib/scenario.mjs';
import { windowTable } from '../../lib/common.mjs';
import { rootOf } from '../../lib/dump.mjs';
import * as I from '../../lib/input.mjs';

// Send the move to the rename field and check the engine's actual hit target, not just the desktop's last cursor.
async function run({ guest, page }) {
  const { base, fresh } = await I.openRename(guest);
  try {
    const table = await windowTable(guest);
    const form = fresh.find((w) => w.cls === 'TNameEditForm');
    const field = fresh.find((w) => w.cls === 'TQuickEdit' && w.rect && rootOf(table, w.lid)?.lid === form?.lid);
    if (!form || !field) return { ok: false, engineState: await I.stateOf(guest), notes: ['no rename text field after F2'] };
    const { x, y, w, h } = field.rect;
    const px = x + Math.floor(w / 2), py = y + Math.floor(h / 2);
    await I.traceOn(guest);
    try {
      const from = await I.logMark(guest);
      const css = await I.cursorAt(guest, page, px, py);
      const lines = await guest.ev(`window.__app.engineLog().slice(${from})`);
      const at = lines.map(I.parseHit).findLastIndex((r) => r?.what === 'move' && r.x === px && r.y === py);
      const hit = at >= 0 ? I.parseHit(lines[at]) : null;
      const fieldAt = hit ? lines.findIndex((line, i) => i > at && line.includes(`wndproc: in input ${hit.final} lid=${field.lid} cls="TQuickEdit" `) && line.includes(' WM_SETCURSOR ')) : -1;
      const end = fieldAt >= 0 ? lines.findIndex((line, i) => i > fieldAt && line.includes(`wndproc: out input ${hit.final} lid=${field.lid} `) && line.includes(' WM_SETCURSOR ')) : -1;
      const choseIbeam = end >= 0 && lines.slice(fieldAt + 1, end).some((line) => line.includes('window-api: SetCursor ') && line.includes(' idc=32513 '));
      return { ok: choseIbeam && css === 'text', engineState: await I.stateOf(guest), notes: [`rename field lid ${field.lid} at ${px},${py}: hit ${hit?.final ?? 'none'}, field chose IDC_IBEAM ${choseIbeam}, cursor ${css}`] };
    } finally {
      await guest.ev('window.__app.windowApiTrace(false)');
    }
  } finally {
    await I.closeFresh(guest, base);
  }
}

export default defineScenario({
  id: 'input/cursor-text-field-ibeam',
  expectFail: null,
  covers: ['input/cursor/text-field'],
  run,
});
