// settings/language-*: one language chosen in Settings > General > Language (the drop-down item `index`). The steps and the judgement are those of
// languageRun (lib/settings.mjs). One difference: once a language is chosen its caption is in that language (Sprache, 语言, ...), so the Language panel is
// not found by /^Language/ after the reload; the panel is then drawn at the place it had in the English run (the window moved by the same offset).
import { withSettings, goTab, panelOnPage, onePopup, itemPlace, engineState, inPanel } from '../../lib/settings.mjs';
import { pixelHashRegion } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';

export async function languageChoose(ctx, index) {
  return withSettings(ctx, async (s) => {
    const g = ctx.guest;
    await goTab(g, 'General');
    const pn = await panelOnPage(g, 'General', /^Language/, s);
    if (!pn) return { ok: false, engineState: await engineState(g), notes: ['no Language panel on General'], results: {} };
    const L = pn.panel.rect;
    const h0 = await pixelHashRegion(g, L);
    const open0 = inPanel(L, pn.w, 60, 30);
    await g.click(open0.x, open0.y);
    await sleep(900);
    const pop = onePopup(await s.popups());
    if (!pop) return { ok: false, engineState: await engineState(g), notes: ['the Language drop-down did not open (one popup)'], results: {} };
    const at = itemPlace(pop, index, 8);
    await g.click(at.x, at.y);
    await sleep(1200);
    const stoppedState = await engineState(g);
    if (stoppedState !== 'engine-idle') {
      return { ok: false, engineState: stoppedState, notes: [`item ${index}: the engine is ${stoppedState} after the choice; the panel is not judged`], results: { index, stopped: true, changed: null, afterReloadDiffers: null } };
    }
    await goTab(g, 'General');
    const open = (await s.popups()).length;
    const h1 = await pixelHashRegion(g, L);
    const w0 = pn.w;
    const w1 = await s.reopen();
    await goTab(g, 'General');
    const at2 = { x: L.x + (w1.ax - w0.ax), y: L.y + (w1.ay - w0.ay), w: L.w, h: L.h };
    const h2 = await pixelHashRegion(g, at2);
    const state = await engineState(g);
    const ok = open === 0 && h1 !== h0 && h2 !== h0 && state === 'engine-idle';
    return { ok, engineState: state, notes: [`item ${index}: drop-down closed ${open === 0}; panel changed ${h1 !== h0}; after reload the panel is drawn and differs from English ${h2 !== h0}`], results: { index, stopped: false, popupsAfter: open, changed: h1 !== h0, afterReloadDiffers: h2 !== h0 } };
  });
}
