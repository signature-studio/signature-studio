// page/html-status-line: window.__app reports engine-idle state programmatically with zero hidden #status DOM chrome.
import { defineScenario } from '../../lib/scenario.mjs';

export default defineScenario({
  id: 'page/html-status-line',
  covers: ['page/html/status-line'],
  async run({ guest, page }) {
    const s = await guest.state();
    const info = await page.evaluate(() => ({
      state: window.__app?.state ?? null,
      statusText: window.__app?.statusText ?? null,
      hasHiddenStatusEl: document.getElementById('status') !== null,
    }));
    const ok = s !== null && s.state === 'engine-idle' && info.state === s.state && !info.hasHiddenStatusEl;
    return { ok, engineState: s?.state ?? null, notes: [`engine ${s?.state}; statusText "${info.statusText}"; #status absent ${!info.hasHiddenStatusEl}`], results: { engine: s?.state ?? null, ...info } };
  },
});
