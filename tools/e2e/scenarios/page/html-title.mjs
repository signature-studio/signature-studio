// page/html-title: the page's title names Signature Studio (or the active guest window title) in its tab.
import { defineScenario } from '../../lib/scenario.mjs';

export default defineScenario({
  id: 'page/html-title',
  covers: ['page/html/title'],
  async run({ guest, page }) {
    const t = await page.title();
    const state = (await guest.state())?.state ?? null;
    const ok = (t.includes('Signature Studio') || t.includes('FL Studio')) && t.trim().length > 'FL Studio'.length;
    return { ok, engineState: state, notes: [`title "${t}"`], results: { title: t } };
  },
});
