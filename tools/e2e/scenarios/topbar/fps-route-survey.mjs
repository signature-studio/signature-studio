// topbar/fps-route-survey: a survey of the top bar's shown parts (TWPControl, TQuickControlBar, TQuickEditToolBar, TQuickEditToolbarPanel incl. splitter-1, TNewMenu),
// the bottom-right part first. A right click at a part's centre opens a drop-down (TQuickPopupMenuWindow); with it open, the guest's memory is read for "Misc" and "View FPS".
// For k = 1..12 the drop-down is opened again, Down is pressed k times and ArrowRight once: a child drop-down that appears is recorded (its k and rectangle), then Escape closes it.
// The notes hold one line per part and the engine's state at the end. ok is true when the survey runs to its end.
import { defineScenario } from '../../lib/scenario.mjs';
import { memHas, pressNamed, stateOf, waitFor, windowsOf } from '../../lib/input.mjs';
import { closeNew, newWindows, openLids, windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';

const CLASS_SLUG = { TWPControl: 'twpcontrol', TQuickControlBar: 'tquickcontrolbar', TQuickEditToolBar: 'tquickedittoolbar', TQuickEditToolbarPanel: 'tquickedittoolbarpanel', TNewMenu: 'tnewmenu' };
const K_MAX = 12;

/** the part's slug as the features name it (lib/topbar.mjs partOf): the n-th shown part of its class by lid; the 13th TQuickEditToolbarPanel is the splitter */
function slugOf(cls, n) {
  if (cls === 'TQuickEditToolbarPanel' && n === 13) return 'splitter-1';
  const base = CLASS_SLUG[cls];
  return n === 1 ? base : `${base}-${n}`;
}

/** the shown parts of the table, the bottom-right one first (the sum of the right and the bottom edges, largest first) */
function shownParts(t) {
  const all = windowsOf(t);
  const parts = [];
  for (const cls of Object.keys(CLASS_SLUG)) {
    all.filter((w) => w.cls === cls && w.vis !== false).sort((a, b) => a.lid - b.lid).forEach((w, i) => {
      parts.push({ lid: w.lid, slug: slugOf(cls, i + 1), rect: w.rect ?? { x: 0, y: 0, w: 0, h: 0 } });
    });
  }
  const edge = (p) => p.rect.x + p.rect.w + p.rect.y + p.rect.h;
  return parts.sort((a, b) => edge(b) - edge(a) || a.lid - b.lid);
}

/** a right click at the point; the first new drop-down since the base (the lowest lid, the one the click opened), or null */
async function openAt(guest, c, base) {
  await guest.rightClick(c.x, c.y);
  return waitFor(async () => (await newWindows(guest, base)).pops[0] ?? null, 2500);
}

/** one part: its note line. The drop-down is closed at the end (Escape, until no new window is left) */
async function surveyPart(guest, part) {
  const r = part.rect;
  if (r.w < 1 || r.h < 1) return `${part.slug}: プルダウン無し（面積 0）`;
  const c = { x: Math.floor(r.x + r.w / 2), y: Math.floor(r.y + r.h / 2) };
  const base = await openLids(guest);
  const drop = await openAt(guest, c, base);
  if (!drop) {
    await closeNew(guest, base);
    return `${part.slug}: プルダウン無し`;
  }
  const misc = await memHas(guest, 'Misc');
  const fps = await memHas(guest, 'View FPS');
  await closeNew(guest, base);
  const kids = [];
  const missed = [];
  for (let k = 1; k <= K_MAX; k++) {
    const b = await openLids(guest);
    const d = await openAt(guest, c, b);
    if (!d) {
      missed.push(k);
      await closeNew(guest, b);
      continue;
    }
    for (let i = 0; i < k; i++) {
      await pressNamed(guest, 'ArrowDown');
      await sleep(120);
    }
    await pressNamed(guest, 'ArrowRight');
    await sleep(600);
    for (const w of (await newWindows(guest, b)).pops) if (w.lid !== d.lid) kids.push({ k, rect: w });
    await closeNew(guest, b);
  }
  const childText = kids.length ? `子メニュー ${kids.map(({ k, rect }) => `k=${k} ${rect.w}x${rect.h} at ${rect.x},${rect.y}`).join(' / ')}` : '子メニュー none';
  const missedText = missed.length ? `; 開き直せず k=${missed.join(',')}` : '';
  return `${part.slug}: プルダウン ${drop.w}x${drop.h} at ${drop.x},${drop.y}; ${childText}${missedText}; Misc ${misc ? '在る' : '無い'}; View FPS ${fps ? '在る' : '無い'}`;
}

export default defineScenario({
  id: 'topbar/fps-route-survey',
  covers: [],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    const base = await openLids(guest);
    const notes = [];
    let ok = false;
    try {
      const parts = shownParts(await windowTable(guest));
      notes.push(`parts ${parts.length} (the shown top bar parts, the bottom-right one first)`);
      for (const part of parts) notes.push(await surveyPart(guest, part));
      ok = true;
    } catch (e) {
      notes.push(`exception: ${String(e?.message ?? e).slice(0, 300)}`);
    }
    await closeNew(guest, base);
    const engineState = await stateOf(guest);
    notes.push(`engine ${engineState}; engine-idle ${engineState === 'engine-idle'}`);
    return { ok, engineState, notes };
  },
});
