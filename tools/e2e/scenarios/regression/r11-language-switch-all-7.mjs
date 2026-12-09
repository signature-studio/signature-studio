// R11 (#1408) language-switch-all-7. Report (L-063, #1383, #1395): the language is changed in Settings > General (the restart prompt is correct, see below);
// after the page is reloaded the chosen language is kept. Expectation, for each of the 7 languages in turn (de, es, fr, ja, ko, vi, zh): the General
// page's Language list chooses it; the engine writes it (window-API trace: RegSetValueExW "Program language"), the restart prompt appears; after the reload the
// engine is idle and reads the same language back (RegQueryValueExW "Program Language" -> found, the same value).
// No mark (Issue #1635): the closed Issues #1395 and #1386 are not marks. The restart prompt is the new top-level window of class TMsgForm. Its caption is compared only
// for the choice made from English (de): a choice made from another language shows the caption in that language (after de the caption is "Sprachwechsel"), so the others are recorded.
// Each prompt is dismissed (Escape, as the visual rows do) before the reload. The Browser face's console errors (about:srcdoc, Blocked script execution) are not a mark:
// a marked scenario must be quiet too (plan.mjs scenarioPasses), so a mark would not excuse them; the run of this scenario shows whether they remain.
import { table, tops, under, settingsPageOf, newTops, startDefault, openSettings, SETTINGS, engineLines, traceOn, kOf, sleep, result } from './common.mjs';
import { waitUntil } from '../../lib/resilience.mjs';
import { installToastWatch } from '../../lib/detect.mjs';

const SCENARIO = {
  name: 'language-switch-all-7',
  report: 'R11',
  covers: ['settings/choice/general-language'],
  expect: 'Settings > General > Language: each of de, es, fr, ja, ko, vi, zh chosen in turn (each from the language before it); the restart prompt (a new TMsgForm window; captioned "Language change" for the choice made from English) appears; after the reload the engine is idle and reads the same language back; English is chosen back at the end',
};
export const LANGUAGES = ['de', 'es', 'fr', 'ja', 'ko', 'vi', 'zh'];
const NAME_OF = {
  en: /English/i, de: /Deutsch|German/i, es: /Español|Espanol|Spanish/i, fr: /Français|Francais|French/i, ja: /日本語|Japanese/i,
  ko: /한국어|Korean/i, vi: /Tiếng Việt|Tieng Viet|Vietnamese/i, zh: /中文|简体|Chinese/i,
};
const SET_LINE = /window-api: RegSetValueExW "[^"]*" "Program language" type=1 size=\d+ value="([^"]*)"/i;
const FOUND_LINE = /window-api: RegQueryValueExW "[^"]*" "Program Language" -> found type=1 size=\d+ value="([^"]*)"/i;
// the restart prompt is FL's message window (class TMsgForm); its caption is RESTART_TITLE in English only, so the caption is compared for the choice made from English
const RESTART_CLASS = 'TMsgForm';
const RESTART_TITLE = 'Language change';
const prompted = (w) => w.cls === RESTART_CLASS;
const restartOf = (shown, from) => shown.some((w) => prompted(w) && (from !== 'en' || w.text === RESTART_TITLE));
// the Language list's items in their order (English first); the popup is assumed to open with the language in use highlighted (the keys count from it;
// the item's name is tried first, and the steps by the keys are used only when the name is not in the list)
const ORDER = ['en', ...LANGUAGES];
const CONTROL = { dx: 12, dy: 20, w: 174, h: 22 };
const LAYOUT_KEYS = ['x', 'y', 'w', 'h'];
// the settings tab bar is cut into 10 equal slots (as the other settings scenarios do)
const TAB_SLOTS = 10;
const TRACE_ON = '(function () { const t = setInterval(() => { if (window.__app) { clearInterval(t); window.__app.windowApiTrace(true); } }, 5); })();';

const lastValue = (lines, re) => { const m = lines.map((l) => re.exec(l)).filter(Boolean); return m.length ? m.at(-1)[1].replace(/\?$/, '') : null; };
// A translated caption changes the tab and panel texts, not the layout: the English General page's layout of all its panels identifies the page
const layoutOf = (panels) => panels.map((w) => LAYOUT_KEYS.map((key) => w[key]).join(',')).join(';');
// a later language's General page keeps the English page's panels in their places (x, y), but a translated caption can resize a panel or leave it without a caption,
// so the page is the General page when all but PLACE_MISSING of the English page's panels have a visible panel at the same place, with or without a caption (a
// caption is not needed to find the place). The Language panel is the panel with a caption at the English Language panel's place, and it must be the only one there.
// Another tab has other places. PLACE_MISSING is a design allowance for the places a translation leaves without a panel (no run artifact measures the count)
const PLACE_MISSING = 2;
const languagePanelOf = (captioned, visible, ref, index) => {
  const at = (list, r) => list.filter((w) => w.x === r.x && w.y === r.y);
  if (ref.filter((r) => at(visible, r).length > 0).length < ref.length - PLACE_MISSING) return [];
  return at(captioned, ref[index]).length === 1 ? at(captioned, ref[index]) : [];
};

/** the sheet of the settings window and its panels as the window table has them now */
async function readPage(guest, st) {
  const after = await table(guest);
  const s = tops(after).find((w) => w.lid === st.lid);
  const sheet = s ? settingsPageOf(after, s) : null;
  if (!sheet) return null;
  const visible = under(after, sheet.lid).filter((w) => w.cls === 'TVectorPanel' && w.vis);
  const panels = visible.filter((w) => w.text);
  return { sheet, panels, visible, windows: after };
}

/** Press a candidate tab in the already-open Settings window. The page is read until its panels stop changing: the engine lays a page out over some frames. */
async function pageAt(guest, st, slot) {
  const t = await table(guest);
  const s = tops(t).find((w) => w.lid === st.lid);
  const bar = s ? under(t, s.lid).find((w) => w.cls === 'TQuickSheetSelector') : null;
  if (!bar) return null;
  await guest.click(bar.ax + ((slot + 0.5) * bar.w) / TAB_SLOTS, bar.ay + bar.h / 2);
  await sleep(700);
  let page = null;
  let last = null;
  // a read a second apart: at a low frame rate (the runner draws a few frames a second) two reads 0.5 s apart can show the same layout before it is laid out
  for (let i = 0; i < 12; i++) {
    page = await readPage(guest, st);
    if (!page) return null;
    const key = `${page.sheet.lid}|${layoutOf(page.visible)}`;
    if (key === last) break;
    last = key;
    await sleep(1000);
  }
  return page;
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
    let generalRef = null;
    let languageIndex = null;
    let current = 'en';
    // a page that cannot find its Language panel is recorded; only reload the page when the engine is no longer idle so healthy tabs do not repeat 2 GB WASM reloads
    const noPanel = async (code, why) => {
      notes.push(`${code}: ${why}`);
      log(notes.at(-1));
      if ((await guest.state())?.state === 'engine-idle') {
        await guest.escape();
        await sleep(300);
        return;
      }
      await page.reload({ waitUntil: 'load', timeout: 120000 });
      await installToastWatch(page);
      await startDefault(guest, log);
    };
    /** the page is loaded again and started; the language it reads back is the one in use (the keys of the next choice count from it) */
    const reloadPage = async () => {
      await page.reload({ waitUntil: 'load', timeout: 120000 }).catch(() => {});
      await installToastWatch(page);
      const back = await startDefault(guest, log).catch(() => ({ ok: false, state: null }));
      const found = lastValue(await engineLines(guest).catch(() => []), FOUND_LINE);
      if (found !== null && ORDER.includes(found)) current = found;
      return back;
    };
    /** one choice of a language: a page whose engine is not idle (stopped by an earlier choice) is loaded again first. A stop or an error during the choice is this
     *  language's row (error), and the page is loaded again, so that the next language runs (all seven are tried; the scenario does not end at the first error) */
    const choose = async (code) => {
      try {
        if ((await guest.state().catch(() => null))?.state !== 'engine-idle') {
          const back = await reloadPage();
          notes.push(`${code}: before the choice, the page reloaded: ${back.ok ? 'engine-idle' : back.state}`);
          log(notes.at(-1));
          if (!back.ok) return { code, error: `the engine did not start before the choice (state ${back.state})` };
        }
        return await chooseIn(code);
      } catch (e) {
        const error = String(e?.message ?? e).slice(0, 300);
        notes.push(`${code}: the choice stopped by an error: ${error}`);
        log(notes.at(-1));
        await reloadPage();
        return { code, error };
      }
    };
    /** the choice in Settings > General, then the page is loaded again and the language it reads back is noted */
    const chooseIn = async (code) => {
      let match = null;
      const from = current;
      // Translations change tab widths, so the English slot is only a hint. The page is matched by the places of its panels relative to the sheet,
      // not by its translated captions or by the index of a panel in the window dump.
      const slots = [...new Set([...(slot === null ? [] : [slot]), ...Array.from({ length: TAB_SLOTS }, (_, i) => i)])];
      const seen = new Map();
      // the Settings tabs are read again after a pause when no Language panel is found (a page is laid out over some frames, slowly at a low frame rate)
      for (let attempt = 0; attempt < 3 && !match; attempt++) {
        if (attempt) await sleep(2000);
        // the window opened by the first attempt is read again: F10 is pressed only when no Settings window is open (a second F10 would close it)
        const settings = tops(await table(guest)).find((w) => w.cls === SETTINGS) ?? (await openSettings(guest));
        if (settings) for (const s of slots) {
          const candidate = await pageAt(guest, settings, s);
          if (!candidate) continue;
          const all = under(candidate.windows, candidate.sheet.lid).filter((w) => w.cls === 'TVectorPanel');
          seen.set(candidate.sheet.lid, `${candidate.sheet.text} (${candidate.panels.length} panels; ${all.map((w) => `${w.vis ? '' : '-'}${w.text || '(none)'}`).join(' | ')})`);
          // a later language's General page: the English page's panel places identify it, and its Language panel is at the English Language panel's place
          const panels = generalRef
            ? languagePanelOf(candidate.panels, candidate.visible, generalRef, languageIndex)
            : candidate.panels.filter((w) => candidate.sheet.text === 'General' && /^Language\b/.test(w.text));
          if (panels.length !== 1) continue;
          match = { ...candidate, panel: panels[0] };
          slot = s;
          break;
        }
      }
      if (!match) {
        const reference = generalRef ? ` (the English General page has ${generalRef.length} panels: ${generalRef.map((w) => w.text).join(' | ')})` : '';
        const why = `no Language panel found in the Settings tabs${reference} (${[...seen.values()].join(', ')})`;
        await noPanel(code, why);
        return { code, error: why };
      }
      const { panel, windows: t, panels: generalPanels } = match;
      generalRef ??= generalPanels;
      languageIndex ??= generalPanels.indexOf(panel);
      const before = t.map((w) => w.lid);
      const kk = await kOf(guest);
      // the list opens after the click: a new top-level window or a new child item with text (the list's items are children of it, as pickLanguage finds them). The keys
      // below must reach it, so its opening is waited for, and the click is repeated once when it has not opened (the runner draws a few frames a second)
      const opened = async () => {
        const t = await table(guest);
        return newTops(t, before).length > 0 || t.some((w) => !before.includes(w.lid) && w.vis && w.text);
      };
      let listed = false;
      for (let i = 0; i < 2 && !listed; i++) {
        await guest.click(panel.ax + (CONTROL.dx + CONTROL.w / 2) * kk, panel.ay + (CONTROL.dy + CONTROL.h / 2) * kk);
        listed = await waitUntil(opened, 5000, 200);
      }
      await sleep(500);
      // its items are its children, so they are searched in the whole window table
      const target = (await table(guest)).find((w) => !before.includes(w.lid) && w.vis && w.text && NAME_OF[code].test(w.text)) ?? null;
      if (target) {
        await guest.click(target.ax + target.w / 2, target.ay + target.h / 2);
      } else {
        // by the keys: the steps count from the language in use (the highlighted item), not from the top of the list
        const steps = ORDER.indexOf(code) - ORDER.indexOf(current);
        for (let i = 0; i < Math.abs(steps); i++) {
          await guest.key(steps > 0 ? 'ArrowDown' : 'ArrowUp', steps > 0 ? 'ArrowDown' : 'ArrowUp', steps > 0 ? 40 : 38);
          await sleep(200);
        }
        await guest.key('Enter', 'Enter', 13);
      }
      // the choice is in when the engine has written it and shown the restart prompt: both are waited for (up to 15 s), not a fixed time
      await waitUntil(async () => newTops(await table(guest), before).some(prompted) && lastValue(await engineLines(guest), SET_LINE) === code, 15000, 300);
      const shown = newTops(await table(guest), before);
      const restart = restartOf(shown, from);
      const written = lastValue(await engineLines(guest), SET_LINE);
      for (let i = 0; i < 3 && newTops(await table(guest), before).some(prompted); i++) {
        await guest.escape();
        await sleep(800);
      }
      // the engine's registry journal takes the choice a moment after the engine shows it: the page is loaded again after that, or the old language is read back
      await sleep(2000);
      await page.reload({ waitUntil: 'load', timeout: 120000 });
      await installToastWatch(page);
      const again = await startDefault(guest, log);
      const reloadState = (await guest.state())?.state ?? null;
      const found = lastValue(await engineLines(guest), FOUND_LINE);
      const kept = found !== null && found === code;
      if (found !== null && ORDER.includes(found)) current = found;
      const row = { code, from, target: target ? target.text : null, written, restart, captions: shown.map((w) => w.text), reloadState, reloadOk: again.ok, found, kept };
      notes.push(`${code} (chosen from ${from}): list ${target ? `"${target.text}"` : 'by keys'}, written ${written}, restart prompt ${restart} (new windows ${JSON.stringify(shown.map((w) => `${w.cls} ${w.text}`))}), reload ${reloadState}, read back ${found} (kept ${kept})`);
      log(notes.at(-1));
      // a stopped engine (the reload did not reach the idle state) is reloaded once more, so that the next language starts from a running engine
      if (!again.ok) {
        await page.reload({ waitUntil: 'load', timeout: 120000 });
        await installToastWatch(page);
        const back = await startDefault(guest, log);
        notes.push(`${code}: after the stop, the page reloaded: ${back.ok ? 'engine-idle' : back.state}`);
        log(notes.at(-1));
      }
      return row;
    };
    for (const code of LANGUAGES) rows.push(await choose(code));
    // the choice reloads the page, so the last language (zh) would stay in use for the scenarios after this one (they start in English): English is chosen back
    const back = await choose('en');
    const settled = (r) => !r.error && r.restart && r.reloadState === 'engine-idle';
    const passes = (r) => settled(r) && r.kept && r.written === r.code;
    // the code the engine writes for English is not measured in the repository: the English row is judged by the value written and the value read back
    const backPasses = (r) => settled(r) && typeof r.written === 'string' && r.written === r.found;
    const ok = rows.length === LANGUAGES.length && rows.every(passes) && backPasses(back);
    // the row that fails is named at the end of the notes (the run's log shows only the last notes of a scenario)
    const faults = (r) => [
      r.error ? `error: ${r.error}` : null,
      !r.error && !r.restart ? 'no restart prompt' : null,
      !r.error && r.reloadState !== 'engine-idle' ? `after the reload ${r.reloadState}` : null,
      !r.error && r.written !== r.code ? `written ${r.written}` : null,
      !r.error && !r.kept ? `read back ${r.found}` : null,
    ].filter(Boolean);
    const failed = [
      ...rows.filter((r) => !passes(r)).map((r) => `${r.code}: ${faults(r).join(', ') || 'not passing'}`),
      ...(backPasses(back) ? [] : [`en (back): ${back.error ? `error: ${back.error}` : `written ${back.written}, read back ${back.found}, reload ${back.reloadState}`}`]),
    ];
    if (failed.length) notes.push(`rows not passing: ${failed.join('; ')}`);
    return result(ok, (await guest.state().catch(() => null))?.state ?? null, notes, { rows, back });
  },
};
