// The rename field wins over the Playlist at the same desktop point until dismissed (#1532).
import { defineScenario } from '../../lib/scenario.mjs';
import { windowTable } from '../../lib/common.mjs';
import { subtree } from '../../lib/dump.mjs';
import * as I from '../../lib/input.mjs';
import { cursorMove } from './_cursor-checks.mjs';

export default defineScenario({
  id: 'input/cursor-text-field-ibeam',
  covers: ['input/cursor/text-field'],
  async run(ctx) {
    const { guest, page } = ctx;
    const playlist = await I.ensureShown(guest, (w) => w.cls === 'TEventEditForm' && /^Playlist\b/.test(w.label ?? ''), 5);
    if (!playlist?.rect) return { ok: false, notes: ['F5 did not show a Playlist rectangle'] };
    const r = playlist.rect;
    // F2 opens the popup near the pointer. Put the pointer well inside the Playlist, not over the toolbar.
    await guest.move(await guest.pointAt(r.x + Math.floor(r.w / 2), r.y + Math.floor(r.h / 2)));
    await I.settle(page);
    const { base, fresh } = await I.openRename(guest);
    let closed = false;
    await I.traceOn(guest);
    try {
      const table = await windowTable(guest);
      const form = fresh.find((w) => w.cls === 'TNameEditForm');
      const fields = form ? new Set(subtree(table, form.lid).map((w) => w.lid)) : new Set();
      const field = fresh.find((w) => w.cls === 'TQuickEdit' && w.rect && fields.has(w.lid));
      if (!field) return { ok: false, notes: ['F2 did not show a TQuickEdit field in the rename box'] };
      const { x, y, w, h } = field.rect;
      const p = { x: x + Math.floor(w / 2), y: y + Math.floor(h / 2) };
      const open = await cursorMove(ctx, p);
      const choseIbeam = open.lid === field.lid && open.hit?.ht === 1 && I.fieldChoseIbeam(open.lines, open.hit.final, field.lid);
      closed = (await I.closeFresh(guest, base)).length === 0;
      await guest.move(await guest.pointAt(p.x - 12, p.y));
      const under = await cursorMove(ctx, p);
      const playlistHit = under.lid === playlist.lid || subtree(await windowTable(guest), playlist.lid).some((w) => w.lid === under.lid);
      return {
        ok: open.settled && choseIbeam && open.css === 'text' && closed && under.settled && playlistHit && under.css !== 'text',
        engineState: await I.stateOf(guest),
        notes: [`rename field lid ${field.lid} at ${p.x},${p.y}: hit lid ${open.lid}, chose IDC_IBEAM ${choseIbeam}, shows text ${open.css === 'text'}; after Escape: hit lid ${under.lid} within Playlist lid ${playlist.lid}: ${playlistHit}, shows text ${under.css === 'text'}`],
      };
    } finally {
      await guest.ev('window.__app.windowApiTrace(false)');
      if (!closed) await I.closeFresh(guest, base);
    }
  },
});
