// R11 (#1408) language-switch-all-7. Report (L-063, #1383, #1395): the language is changed in Settings > General (the restart prompt "Language change" is
// correct); after the page is reloaded the chosen language is kept. Expectation, for each of the 7 languages in turn (de, es, fr, ja, ko, vi, zh): the General
// page's Language list chooses it; the engine writes it (window-API trace: RegSetValueExW "Program language"), the restart prompt appears; after the reload the
// engine is idle and reads the same language back (RegQueryValueExW "Program Language" -> found, the same value).
import { table, tops, under, settingsPageOf, newTops, startDefault, openSettings, engineLines, traceOn, kOf, sleep, result } from './common.mjs';

const SCENARIO = {
  name: 'language-switch-all-7',
  report: 'R11',
  expect: 'Settings > General > Language: each of de, es, fr, ja, ko, vi, zh chosen in turn; the restart prompt appears; after the reload the engine is idle and reads the same language back',
};
export const LANGUAGES = ['de', 'es', 'fr', 'ja', 'ko', 'vi', 'zh'];
const LIST = ['en', ...LANGUAGES];
const NAME_OF = {
  de: /Deutsch|German/i, es: /Español|Espanol|Spanish/i, fr: /Français|Francais|French/i, ja: /日本語|Japanese/i,
  ko: /한국어|Korean/i, vi: /Tiếng Việt|Tieng Viet|Vietnamese/i, zh: /中文|简体|Chinese/i,
};
const RESTART_TITLE = {
  en: /^Language change$/, de: /^Sprachwechsel$/, es: /^Cambio de lenguaje$/, fr: /^Changer de langue$/,
  // The window dump substitutes '?' for characters it cannot encode.
  ja: /^(?:言語の変更|\?{4})$/, ko: /^(?:언어 변경|\?+\s*\?+)$/, vi: /^Thay .* ng.n ng.$/i,
};
const SET_LINE = /window-api: RegSetValueExW "[^"]*" "Program language" type=1 size=\d+ value="([^"]*)"/i;
const FOUND_LINE = /window-api: RegQueryValueExW "[^"]*" "Program Language" -> found type=1 size=\d+ value="([^"]*)"/i;
const CONTROL = { dx: 12, dy: 20, w: 174, h: 22 };
const LAYOUT_KEYS = ['x', 'y', 'w', 'h'];
const TAB_PROBES = 20;
const TRACE_ON = '(function () { const t = setInterval(() => { if (window.__app) { clearInterval(t); window.__app.windowApiTrace(true); } }, 5); })();';

const lastValue = (lines, re) => { const m = lines.map((l) => re.exec(l)).filter(Boolean); return m.length ? m.at(-1)[1].replace(/\?$/, '') : null; };

/** Press a candidate tab in the already-open Settings window. */
async function pageAt(guest, st, slot) {
  const t = await table(guest);
  const s = tops(t).find((w) => w.lid === st.lid);
  const bar = s ? under(t, s.lid).find((w) => w.cls === 'TQuickSheetSelector') : null;
  if (!bar) return null;
  await guest.click(bar.ax + ((slot + 0.5) * bar.w) / TAB_PROBES, bar.ay + bar.h / 2);
  await sleep(700);
  const after = await table(guest);
  const sheet = settingsPageOf(after, s);
  if (!sheet) return null;
  const panels = under(after, sheet.lid).filter((w) => w.cls === 'TVectorPanel' && w.vis && w.text);
  return { sheet, panels, windows: after };
}

export default {
  ...SCENARIO,
  async run({ guest, page, log }) {
    const start = await startDefault(guest, log);
    if (!start.ok) return result(false, start.state, start.notes);
    await traceOn(guest);
    await page.addInitScript(TRACE_ON);
    const notes = [...start.notes];
    const rows = [];
    let slot = null;
    let current = 'en';
    let languagePanelLayout = null;
    // a language that cannot be run is recorded; only reload the page when the engine is no longer idle so healthy tabs do not repeat 2 GB WASM reloads
    const giveUp = async (code, why) => {
      rows.push({ code, error: why });
      notes.push(`${code}: ${why}`);
      log(notes.at(-1));
      if (code === LANGUAGES.at(-1)) return;
      if ((await guest.state())?.state === 'engine-idle') {
        await guest.escape();
        await sleep(300);
        return;
      }
      await page.reload({ waitUntil: 'load', timeout: 120000 });
      await startDefault(guest, log);
    };
    for (const code of LANGUAGES) {
      const settings = await openSettings(guest);
      let match = null;
      // Translations change tab widths, so the English slot is only a hint. Match the panel's layout relative to the sheet,
      // not its translated caption or its index in the window dump.
      const slots = [...new Set([...(slot === null ? [] : [slot]), ...Array.from({ length: TAB_PROBES }, (_, i) => i)])];
      const seen = new Map();
      if (settings) for (const s of slots) {
        const candidate = await pageAt(guest, settings, s);
        if (!candidate) continue;
        seen.set(candidate.sheet.lid, candidate.sheet.text);
        const panels = languagePanelLayout
          ? candidate.panels.filter((w) => LAYOUT_KEYS.every((key) => w[key] === languagePanelLayout[key]))
          : candidate.panels.filter((w) => candidate.sheet.text === 'General' && /^Language\b/.test(w.text));
        if (panels.length !== 1) continue;
        match = { ...candidate, panel: panels[0] };
        slot = s;
        break;
      }
      if (!match) { await giveUp(code, `no Language panel found in the Settings tabs (${[...seen.values()].join(', ')})`); continue; }
      const { sheet: general, panel, windows: t } = match;
      languagePanelLayout ??= panel;
      const before = t.map((w) => w.lid);
      const kk = await kOf(guest);
      await guest.click(panel.ax + (CONTROL.dx + CONTROL.w / 2) * kk, panel.ay + (CONTROL.dy + CONTROL.h / 2) * kk);
      await sleep(1500);
      const items = under(await table(guest), general.lid).filter((w) => !before.includes(w.lid) && w.vis && w.text);
      const listed = (await table(guest)).filter((w) => !before.includes(w.lid) && w.vis && w.text);
      const target = [...items, ...listed].find((w) => NAME_OF[code].test(w.text)) ?? null;
      if (target) {
        await guest.click(target.ax + target.w / 2, target.ay + target.h / 2);
      } else {
        // the list opens at the language chosen before (the engine's last write) and wraps: the steps down are counted from there
        const steps = (LIST.indexOf(code) - LIST.indexOf(current) + LIST.length) % LIST.length;
        for (let i = 0; i < steps; i++) { await guest.key('ArrowDown', 'ArrowDown', 40); await sleep(200); }
        await guest.key('Enter', 'Enter', 13);
      }
      await sleep(2500);
      const prompts = newTops(await table(guest), before).filter((w) => w.cls === 'TMsgForm');
      const restart = prompts.some((w) => RESTART_TITLE[current]?.test(w.text));
      const written = lastValue(await engineLines(guest), SET_LINE);
      await page.reload({ waitUntil: 'load', timeout: 120000 });
      const again = await startDefault(guest, log);
      const reloadState = (await guest.state())?.state ?? null;
      const found = lastValue(await engineLines(guest), FOUND_LINE);
      const kept = found !== null && found === code;
      const row = { code, target: target ? target.text : null, written, restart, reloadState, reloadOk: again.ok, found, kept };
      rows.push(row);
      current = written ?? current;
      notes.push(`${code}: list ${target ? `"${target.text}"` : 'by keys'}, written ${written}, restart prompt ${restart} (${JSON.stringify(prompts.map((w) => w.text))}), reload ${reloadState}, read back ${found} (kept ${kept})`);
      log(notes.at(-1));
      // a stopped engine (the reload did not reach the idle state) is reloaded once more, so that the next language starts from a running engine
      if (!again.ok) {
        await page.reload({ waitUntil: 'load', timeout: 120000 });
        const back = await startDefault(guest, log);
        notes.push(`${code}: after the stop, the page reloaded: ${back.ok ? 'engine-idle' : back.state}`);
        log(notes.at(-1));
      }
    }
    const ok = rows.length === LANGUAGES.length && rows.every((r) => !r.error && r.restart && r.kept && r.reloadState === 'engine-idle' && r.written === r.code);
    return result(ok, (await guest.state())?.state ?? null, notes, { rows });
  },
};
