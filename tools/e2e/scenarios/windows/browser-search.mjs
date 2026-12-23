// windows/browser-search (Issue #2818): typing into the Browser's search field narrows its list. The list is a document of the Browser's face (iframe[data-ss-webview2]),
// read through the page as browser-preview does, and a row is an icon wrapper of #gridContent. The steps before the search are browser-preview's: the Welcome is closed,
// the default project opens, and the list must have rows. Then the field gets a text that no row has: the row count must drop below the count before the typing. The field
// is cleared: the count must come back to the count before. ok is decided by the row count alone, never by a picture; the first row's text is written in the notes.
import { waitUntil } from '../../lib/audio.mjs';
import { closeWelcome, dismissProblems, noThanks, waitProjectOpen, waitStable } from '../../lib/flow.mjs';
import { defineScenario } from '../../lib/scenario.mjs';

const ROWS = '#gridContent .fls-grid--icon-wrapper';
const FIELDS = ['input[type="search"]', 'input[placeholder*="earch" i]', 'input[aria-label*="earch" i]'];
const NO_MATCH = 'zqxv-no-such-sound';
const LIST_MS = 60000;
const COUNT_MS = 8000;

export default defineScenario({
  id: 'windows/browser-search',
  covers: ['windows/browser/search'],
  displays: ['4k-dpr1'],
  atStartup: true,
  needsMs: 360000,
  async run({ guest, page, log }) {
    const first = await waitStable(guest, 180000);
    if (first.state !== 'engine-idle') return { ok: false, engineState: first.state };
    await noThanks(guest);
    await closeWelcome(guest);
    const project = await waitProjectOpen(guest, first.title, 120000);
    if (!project.opened) return { ok: false, engineState: project.state, notes: ['既定のプロジェクトが開かなかった'] };
    await dismissProblems(guest);

    const face = page.frameLocator('iframe[data-ss-webview2]');
    const rows = face.locator(ROWS);
    const listed = await waitUntil(async () => (await rows.count()) > 0, LIST_MS, 500);
    const before = await rows.count();
    const firstText = listed ? (await rows.first().textContent() ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) : null;

    let field = null, fieldSel = null;
    for (const sel of FIELDS) {
      const loc = face.locator(sel).first();
      if ((await loc.count()) > 0) {
        field = loc;
        fieldSel = sel;
        break;
      }
    }
    if (!listed || !field) {
      const inputs = await face.locator('input').count();
      const end = await guest.state();
      const notes = [`一覧の行 ${before}（描画された ${listed}）、検索欄 ${field ? fieldSel : '見つからない'}、面の input ${inputs} 件`];
      log(notes[0]);
      return { ok: false, engineState: end.state, notes };
    }

    await field.click({ timeout: 5000 });
    await field.fill('');
    await field.pressSequentially(NO_MATCH, { delay: 40 });
    const narrowed = await waitUntil(async () => (await rows.count()) < before, COUNT_MS, 200);
    const typed = await rows.count();

    await field.fill('');
    const restored = await waitUntil(async () => (await rows.count()) === before, COUNT_MS, 200);
    const cleared = await rows.count();

    const end = await guest.state();
    const ok = end.state === 'engine-idle' && narrowed && restored;
    const notes = [
      `Browser の検索欄（${fieldSel}）: "${NO_MATCH}" を入れる前の行 ${before}、入れた後 ${typed}（絞り込まれた ${narrowed}）、消した後 ${cleared}（戻った ${restored}）`,
      `先頭の行: "${firstText}"`,
    ];
    log(notes[0]);
    return { ok, engineState: end.state, notes, results: { field: fieldSel, rowsBefore: before, rowsTyped: typed, rowsCleared: cleared, narrowed, restored } };
  },
});
