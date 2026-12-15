// page/persist-fresh-profile-no-cdp: a first visit has no persistent-storage grant. The runner's page is granted by CDP (lib/browser.mjs newPage), so this scenario
// makes a context of its own from the same browser and never grants the permission: its first start is the first visit. navigator.storage.persist() is then
// false, and the start must still go on: the storage gate is best-effort while OPFS works (app/src/engine/persist-check.ts), it does not stop the page, and it
// writes a warning to the page log (app/src/main.ts). The page is watched as the runner watches its own (lib/detect.mjs): its errors, failed requests, stuck
// toasts and engine stops must be 0. The runner's page is started first (ownPage); this context is closed after the check.
import { defineScenario } from '../../lib/scenario.mjs';
import { Guest } from '../../lib/guest.mjs';
import { startProject } from '../../lib/common.mjs';
import { attachDetectors, installToastWatch, toastState, watchEngine } from '../../lib/detect.mjs';

const GATE = `(() => {
  const g = window.__app && window.__app.storageGate;
  return g ? { ok: g.ok, status: g.status, opfs: g.opfs, persisted: g.persisted } : null;
})()`;

const WARNED = `(() => {
  const lines = window.__app ? window.__app.pageLog() : [];
  return lines.some((l) => l.startsWith('[warn] persistent storage not granted (best-effort OPFS)'));
})()`;

export default defineScenario({
  id: 'page/persist-fresh-profile-no-cdp',
  covers: ['page/module/persist'],
  ownPage: true,
  async run({ page, origin }) {
    const browser = page.context().browser();
    if (!browser) return { ok: false, notes: ['no browser to open a context of its own'] };
    const viewport = page.viewportSize();
    const dpr = await page.evaluate(() => window.devicePixelRatio);
    const context = await browser.newContext({ viewport, deviceScaleFactor: dpr, screen: viewport });
    let watch = null;
    try {
      const fresh = await context.newPage();
      const det = attachDetectors(fresh);
      const cdp = await context.newCDPSession(fresh);
      const guest = new Guest(fresh, cdp, origin);
      await fresh.goto(`${origin}/`, { waitUntil: 'load', timeout: 120000 });
      await installToastWatch(fresh);
      watch = watchEngine(guest);
      const r = await startProject(guest);
      const gate = await guest.ev(GATE);
      const warned = await guest.ev(WARNED);
      const eng = await watch.stop();
      const toasts = await toastState(fresh).catch(() => ({ stuck: 0 }));
      const best = gate !== null && gate.ok === true && gate.opfs === true && gate.persisted === false && gate.status === 'best-effort';
      const clean = det.pageErrors === 0 && det.consoleErrors === 0 && det.failedRequests === 0 && eng.stops === 0 && toasts.stuck === 0;
      return {
        ok: r.opened === true && r.state === 'engine-idle' && best && warned === true && clean,
        engineState: r.state,
        notes: [
          `storage gate ${JSON.stringify(gate)}`,
          `warning in the page log: ${warned}`,
          `page errors ${det.pageErrors}, console errors ${det.consoleErrors}, failed requests ${det.failedRequests}, engine stops ${eng.stops}, stuck toasts ${toasts.stuck}`,
          `title "${r.title}"`,
        ],
      };
    } finally {
      if (watch) await watch.stop().catch(() => {});
      await context.close().catch(() => {});
    }
  },
});
