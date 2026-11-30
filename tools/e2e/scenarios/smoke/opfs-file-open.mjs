// smoke/opfs-file-open (Harness V2):
// Guards the OPFS File->Open invariant (L-083 / #1519): Ctrl+O MUST open the OPFS file manager modal
// (`#fx-input-files`) and MUST NEVER invoke the browser's native file chooser (`Page.fileChooserOpened` === 0).
import { clickElement, closeWelcome, dismissProblems, noThanks, sleep, waitListing, waitProjectOpen, waitStable, WELCOME, WINDOW } from '../../lib/flow.mjs';

export default {
  name: 'opfs-file-open',
  expectFail: null,
  async run({ guest, cdp, log }) {
    const notes = [];
    const first = await waitStable(guest, 180000);
    notes.push(`first state ${first.state} after ${first.waitedMs} ms`);
    if (first.state !== 'engine-idle') return { ok: false, engineState: first.state, notes };
    if (await guest.findWindow((w) => w.cls === WELCOME)) {
      await noThanks(guest);
      await closeWelcome(guest);
    }
    const def = await waitProjectOpen(guest, first.title, 120000);
    if (!def.opened) return { ok: false, engineState: def.state, notes: [...notes, 'default project did not open'] };
    await dismissProblems(guest);

    let nativeChooserCount = 0;
    const onChooser = () => { nativeChooserCount++; };
    await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true });
    cdp.on('Page.fileChooserOpened', onChooser);
    let modalOpened = false;
    try {
      await guest.focusDesktop();
      await guest.ctrl('KeyO', 'o', 79);
      const t0 = Date.now();
      while (Date.now() - t0 < 40000) {
        if (await guest.ev(WINDOW)) { modalOpened = true; break; }
        if (nativeChooserCount > 0) break;
        await sleep(300);
      }
      if (modalOpened) {
        await waitListing(guest, 15000);
        const closedByBtn = await clickElement(guest, '#fx-close');
        if (!closedByBtn) await guest.escape();
        await sleep(500);
      }
    } finally {
      cdp.off?.('Page.fileChooserOpened', onChooser);
      await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
    }
    const end = (await guest.state().catch(() => null)) ?? { state: 'unreadable' };
    const ok = modalOpened && nativeChooserCount === 0 && end.state === 'engine-idle';
    notes.push(`OPFS modal opened: ${modalOpened}, native fileChooser count: ${nativeChooserCount}, end state: ${end.state}`);
    log(notes.at(-1));
    return {
      ok,
      engineState: end.state,
      notes,
      results: { modalOpened, nativeChooserCount },
    };
  },
};
