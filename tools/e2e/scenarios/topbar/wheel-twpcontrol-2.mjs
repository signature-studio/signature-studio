// The Browser's WebView2 list scrolls in an iframe, which is not in the guest framebuffer.
import { windowTable } from '../../lib/common.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { sleep } from '../../lib/flow.mjs';
import { defineScenario } from '../../lib/scenario.mjs';
import { findPart, partOf } from '../../lib/topbar.mjs';

function browserList({ start, end }) {
  let best = null;
  for (const frame of document.querySelectorAll('iframe[data-ss-webview2]')) {
    const bounds = frame.getBoundingClientRect();
    const doc = frame.contentDocument;
    if (!doc || bounds.right <= start.x || bounds.left >= end.x || bounds.bottom <= start.y || bounds.top >= end.y) continue;
    for (const el of doc.querySelectorAll('*')) {
      if (el.clientHeight === 0 || el.scrollHeight <= el.clientHeight) continue;
      const { overflowY } = doc.defaultView.getComputedStyle(el);
      if (overflowY !== 'auto' && overflowY !== 'scroll') continue;
      const r = el.getBoundingClientRect();
      const left = Math.max(start.x, bounds.left, bounds.left + r.left);
      const right = Math.min(end.x, bounds.right, bounds.left + r.right);
      const top = Math.max(start.y, bounds.top, bounds.top + r.top);
      const bottom = Math.min(end.y, bounds.bottom, bounds.top + r.bottom);
      const area = (right - left) * (bottom - top);
      if (right <= left || bottom <= top || area <= (best?.area ?? 0)) continue;
      const x = (left + right) / 2, y = (top + bottom) / 2;
      if (document.elementFromPoint(x, y) !== frame || !el.contains(doc.elementFromPoint(x - bounds.left, y - bounds.top))) continue;
      best = { el, x, y, area };
    }
  }
  return best;
}

export default defineScenario({
  id: 'topbar/wheel-twpcontrol-2',
  covers: ['topbar/wheel/twpcontrol-2', 'topbar/part/twpcontrol-2'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest, page }) {
    const table = await windowTable(guest);
    const part = findPart(table, partOf('twpcontrol-2'));
    const rect = part && absoluteRect(table, part.lid);
    if (!rect?.w || !rect.h) return { ok: false, notes: ['Browser TWPControl is missing or empty'] };

    const start = await guest.pointAt(rect.x, rect.y);
    const end = await guest.pointAt(rect.x + rect.w, rect.y + rect.h);
    const scroller = await page.evaluateHandle(browserList, { start, end });
    try {
      const point = await scroller.evaluate((target) => target && { x: target.x, y: target.y });
      if (!point) return { ok: false, notes: ['No visible Browser list inside the TWPControl'] };
      const position = () => scroller.evaluate(({ el }) => el.isConnected ? el.scrollTop : null);
      const before = await position();
      await sleep(1000);
      const control = await position();
      const notch = 120 * await guest.ev('window.devicePixelRatio');
      const wheel = async (deltaY) => {
        for (let i = 0; i < 3; i++) {
          await guest.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY, pointerType: 'mouse' });
          await sleep(300);
        }
      };
      await wheel(notch);
      await sleep(1200);
      const after = await position();
      const ok = before !== null && before === control && after !== null && after > control;
      if (ok) await wheel(-notch);
      return { ok, notes: [`Browser face scrollTop: ${before} → ${control} (idle) → ${after} (wheel)`], results: [{ lid: part.lid, rect, point, before, control, after }] };
    } finally {
      await scroller.dispose();
    }
  },
});
