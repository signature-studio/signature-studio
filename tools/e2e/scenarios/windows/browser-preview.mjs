import { snap, waitUntil, windowOf } from '../../lib/audio.mjs';
import { closeWelcome, dismissProblems, noThanks, sleep, waitProjectOpen, waitStable } from '../../lib/flow.mjs';
import { defineScenario } from '../../lib/scenario.mjs';

export default defineScenario({
  id: 'windows/browser-preview',
  covers: ['windows/browser/preview'],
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

    // In the narrow Browser face the first row's play button only appears when its icon wrapper is hovered.
    const face = page.frameLocator('iframe[data-ss-webview2]');
    const icon = face.locator('#gridContent .fls-grid--icon-wrapper').first();
    const play = icon.locator('[id="fls-click-event-file-play"]');
    const stop = icon.locator('[id="fls-click-event-file-stop"]');
    await icon.hover({ timeout: 20000 });
    const before = await windowOf(guest, 400);

    const responses = [];
    const observe = (r) => {
      const method = r.request().method();
      const headers = r.headers();
      const pathname = new URL(r.url()).pathname;
      if (responses.length >= 8) return;
      if (method === 'POST' && pathname.includes('/account/file-preview/')) {
        responses.push(`file-preview: HTTP ${r.status()} ${headers['content-type'] ?? ''}`);
      } else if (pathname === '/_net' && /\.ogg(?:\?|$)/i.test(headers['x-net-final-url'] ?? '')) {
        responses.push(`OGG: upstream HTTP ${headers['x-net-status']}`);
      }
    };
    page.on('response', observe);
    try {
      const baseline = await snap(guest);
      let previous = baseline.n;
      let maxAudible = 0;
      let sawStop = false;
      await play.click({ timeout: 5000 });
      // Use recent audible output, not the icon change alone or a cumulative counter from earlier playback.
      const started = await waitUntil(async () => {
        const current = (await snap(guest)).n;
        maxAudible = Math.max(maxAudible, current - previous);
        const audible = current - previous >= 5;
        previous = current;
        const active = await stop.isVisible();
        sawStop ||= active;
        return audible && active;
      }, 15000, 80);
      let after = null;
      if (started) {
        await stop.click({ timeout: 2000 });
        await play.waitFor({ state: 'visible', timeout: 2000 });
        await sleep(250);
        after = await windowOf(guest, 500);
      }
      const end = await guest.state();
      const ok = end.state === 'engine-idle' && before.quanta > 0 && before.nonSilent === 0 && started && after?.quanta > 0 && after.nonSilent === 0;
      const notes = [`Preview: non-silent quanta before=${before.nonSilent}, max while starting=${maxAudible}, started=${started}, after stop=${after?.nonSilent ?? '未測定'}`];
      if (!started) {
        const { d } = await snap(guest);
        notes.push(`Preview start: stop control=${sawStop}, cumulative non-silent quanta=${previous - baseline.n}, context=${d.ctxState}, device=${d.deviceState}`);
      }
      log(notes[0]);
      return { ok, engineState: end.state, notes };
    } finally {
      page.off('response', observe);
      log(`Preview responses: ${responses.join('; ') || 'なし'}`);
    }
  },
});
