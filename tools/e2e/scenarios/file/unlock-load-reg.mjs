// Exercise the guest's own file picker and parser without supplying a real license.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, menuPath, openLids, waitWindow } from '../../lib/common.mjs';
import { clearMissingPlugins } from '../../lib/file.mjs';

const payload = Buffer.from(
  '\uFEFFWindows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Software\\Synthetic]\r\n"Dummy"=hex:01,00,ff\r\n',
  'utf16le',
);

export default defineScenario({
  id: 'file/unlock-load-reg',
  covers: ['menus/item/help-4'],
  displays: ['4k-dpr1'],
  async run({ guest, page }) {
    const name = `synthetic-unlock-${randomUUID()}.Reg`;
    await clearMissingPlugins(guest);
    const base = await openLids(guest);
    await menuPath(guest, ['Help', '#4']);
    const form = await waitWindow(guest, 'TUnlockForm', 10000);
    assert.ok(form, 'Help did not open the guest Unlock form');
    // Windowless guest buttons: Unlock with file, then Load license file.
    await guest.click(form.x + Math.round(form.w * 0.74), form.y + Math.round(form.h * 0.27));
    await guest.click(form.x + Math.round(form.w * 0.74), form.y + Math.round(form.h * 0.47));
    const picker = page.locator('#filedlg');
    assert.match(await picker.locator('#fx-filter option:checked').innerText({ timeout: 15000 }), /\*\.reg/i);

    await guest.ev('window.__app.windowApiTrace(true)');
    try {
      await picker.locator('#fx-input-files').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: payload });
      await picker.locator(`[data-name="${name}"]`).click();
      await picker.locator('#fx-ok').click();
      await picker.locator('#fx-filter').waitFor({ state: 'detached' });
      const rejection = await waitWindow(guest, 'TMsgForm', 15000);
      assert.equal(rejection?.title, 'Error', 'the guest must reject the unsigned fixture');
      await page.waitForFunction(({ name, size }) => window.__app.engineLog().some(
        (line) => line.includes('vfs-read:') && line.endsWith(`\\${name}" at 0 ${size} bytes`),
      ), { name, size: payload.length }, { timeout: 10000 });
      const inJournal = await page.evaluate(async (name) => {
        const root = await navigator.storage.getDirectory();
        const state = await (await root.getDirectoryHandle('ss')).getDirectoryHandle('state');
        const file = await (await state.getFileHandle('hkcu.log')).getFile();
        const bytes = new Uint8Array(await file.arrayBuffer());
        return [bytes, bytes.subarray(1)].some((b) => new TextDecoder('utf-16le').decode(b).includes(name));
      }, name);
      assert.equal(inJournal, false, 'the registry selection was incorrectly added to Recent projects');
    } finally {
      await guest.ev('window.__app.windowApiTrace(false)');
      await closeNew(guest, base);
    }
    return { ok: true, engineState: (await guest.state())?.state ?? null };
  },
});
