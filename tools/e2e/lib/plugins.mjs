// The plugins' steps (Issue #1493; the insertion and the observations: Issue #1508): the shared parts of the plugin scenarios (scenarios/plugins/builtin-*.mjs, external-*.mjs, position-*.mjs, and the tool and preset scenarios).
// A plugin is put in a Mixer insert slot from the Plugin database: a slow double-click selects Insert 1 (its panel with Slot 1..10 appears at the right edge of the Mixer window);
// a click on Slot 1 opens the picker (More plugins..., Plugin database, Categories / Simple / Tree); the Plugin database item opens the Browser's Plugin database (Installed).
// The places are fractions of the Mixer window's size (measured at 4k-dpr1: the window is 3436 x 500 guest px). The UI is drawn at the display's scale, so the places follow the window.
// The insertion stops when the row cannot be located (#1508; Issue #1550, measured at 4k-dpr1 in shard 1/11; Issue #1785; Issue #2253): the Installed listings write both
// counts (`enum-dir`) and deterministic sorted entry names (`enum-dir-entries`) in the page's engine log, and its rows change the picture, so the row is located once INSTALLED_ROW is measured.
// Pure parts (the row and the source of a generated scenario) come first; the runtime parts use the page's reads (window table, engine log, picture) and real mouse and key events.
import { windowTable, openLids, newWindows, pixelHashRegion, guestText } from './common.mjs';
import { absoluteRect } from './dump.mjs';
import { sleep } from './flow.mjs';
import { ensureMixer } from './input.mjs';

export const FEATURE_KINDS = ['window', 'param', 'audio', 'stop'];
export const INSERT1 = { fx: 125 / 3436, fy: 72 / 500 };
export const SLOT1 = { fx: 3252 / 3436, fy: 70 / 500 };
export const DB_ITEM = { dx: 60, dy: 30 };
/** the Installed row of the Browser's tree, and the area under it where its rows are drawn (guest px at 4k-dpr1) */
export const INSTALLED = { x: 70, y: 183 };
export const INSTALLED_LIST = { x: 0, y: 200, w: 372, h: 160 };
/** the first row's top and a row's height of that list (guest px at 4k-dpr1), measured from the picture (#1785); null until measured, so no row is located */
export const INSTALLED_ROW = null;
export const POPUP = 'TQuickPopupMenuWindow';
export const MIXER = 'TFXForm';
export const DB_TEXT = /Plugin database\\Installed/;
const INSTALLED_UNDER = /[\\/]plugin database[\\/]installed[\\/]/i;
const ENUM_INSTALLED = /enum-dir: (\d+) ".*Plugin database\\Installed\\\*\.\*"/;
const ENUM_DIR = /enum-dir: (\d+) "([^"]*)"/;
const ENUM_ENTRIES = /^(?:\[err\]\s+)?enum-dir-entries: (\d+)(.*)$/;
const PLUGIN_EXT = /\.(?:fst|nfo)$/i;

function decodeQuotedUnits(s) {
  return String(s).replace(/\\u([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

/** parses a single `enum-dir-entries: <count> "<name>" ...` line (from lift/runtime/ss_vfs.c #2253); returns raw entry names in engine order, or null if malformed / count mismatch */
export function parseEnumDirEntries(line) {
  const m = ENUM_ENTRIES.exec(String(line ?? ''));
  if (!m) return null;
  const expected = Number(m[1]);
  const rest = m[2];
  if (rest.trimEnd().replace(/\s+"[^"]*"/g, '') !== '') return null;
  const entries = [];
  for (const qm of rest.matchAll(/"([^"]*)"/g)) {
    entries.push(decodeQuotedUnits(qm[1]));
  }
  return entries.length === expected ? entries : null;
}

function normalizeDisplayEntries(rawEntries) {
  const seen = new Set();
  const out = [];
  for (const raw of rawEntries) {
    const name = raw.replace(PLUGIN_EXT, '');
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/** pairs every `enum-dir` under `Plugin database\Installed\` with its following `enum-dir-entries` line; latest listing wins per normalized path */
export function installedListings(lines) {
  const byPath = new Map();
  let pending = null;
  for (const raw of Array.isArray(lines) ? lines : []) {
    const line = String(raw ?? '');
    const dir = ENUM_DIR.exec(line);
    if (dir) {
      const path = decodeQuotedUnits(dir[2]);
      pending = INSTALLED_UNDER.test(path) ? { path, count: Number(dir[1]) } : null;
      continue;
    }
    if (pending && ENUM_ENTRIES.test(line)) {
      const rawEntries = parseEnumDirEntries(line);
      if (rawEntries !== null && rawEntries.length === pending.count) {
        const key = pending.path.replace(/\//g, '\\').toLowerCase();
        byPath.set(key, {
          path: pending.path,
          count: pending.count,
          rawEntries,
          entries: normalizeDisplayEntries(rawEntries),
        });
      }
      pending = null;
    }
  }
  return [...byPath.values()];
}

/**
 * deterministic display-name order derived from `enum-dir-entries` under `Plugin database\Installed\`: preserves the engine's `ss_w_icmp` order over raw filenames
 * with `.fst`/`.nfo` stripped and deduplicated (not re-sorted by display name). Searches logged `Installed` subfolder listings without assuming which subfolder the
 * Browser tree currently has expanded; returns null when no `enum-dir-entries` listing is in `lines`, or `[]` when listings exist but do not contain `name`.
 */
export function installedOrder(lines, name = null, { kind = null } = {}) {
  const listings = installedListings(lines);
  if (listings.length === 0) return null;
  if (!name) {
    const root = listings.find((l) => /[\\/]plugin database[\\/]installed[\\/]\*\.\*$/i.test(l.path));
    return (root ?? listings[0]).entries;
  }
  const preferredRe =
    kind === 'effects'
      ? /[\\/]installed[\\/]effects[\\/]/i
      : kind === 'generators'
        ? /[\\/]installed[\\/]generators[\\/]/i
        : kind === 'external'
          ? /[\\/]vst3[\\/]/i
          : null;
  if (preferredRe) {
    const pref = listings.find((l) => preferredRe.test(l.path) && l.entries.includes(name));
    if (pref) return pref.entries;
  }
  const hit = listings.find((l) => l.entries.includes(name));
  return hit ? hit.entries : [];
}

/** the built-in and external rows of the generated plugins table (features/generated/plugins.tsv): main-effects, main-generators, external; `tool` rows are not plugins */
export function pluginRows(tsvText) {
  const lines = String(tsvText).split(/\r?\n/).filter((l) => l.length > 0 && !l.startsWith('#'));
  const head = lines[0].split('\t');
  return lines.slice(1).map((l) => Object.fromEntries(l.split('\t').map((c, i) => [head[i], c]))).filter((r) => /^plugins\//.test(r.id));
}

/** the plugin's kind for the scenario: effects, generators, or external (null for the tools) */
export function kindOf(row) {
  if (row.kind === 'main-effects') return 'effects';
  if (row.kind === 'main-generators') return 'generators';
  if (row.kind === 'external') return 'external';
  return null;
}

/** the Issue numbers (`#n`) of the table's batch rows that list a built-in plugin, in the table's order: `内蔵エフェクト N: a・b を…` (effects) and
 *  `内蔵インストゥルメント N: …` (generators). A row that names one plugin only is not a batch. Closed Issues are included: the caller leaves them out */
export function batchIssuesNaming(name, kind, issuesTsv) {
  const rows = String(issuesTsv).split(/\r?\n/).slice(1).map((l) => l.split('\t')).filter((f) => f.length >= 3);
  const batch = kind === 'effects' ? /内蔵エフェクト \d+: (.*?) を/ : kind === 'generators' ? /内蔵インストゥルメント \d+: (.*?) を/ : null;
  if (!batch) return [];
  const listed = (title) => {
    const m = batch.exec(title);
    return m !== null && m[1].split('・').map((s) => s.trim()).includes(name);
  };
  return rows.filter((f) => listed(f[2])).map((f) => `#${f[1].replace('#', '')}`);
}

/** the rectangle of the Mixer window (guest px), or null when it is not shown */
export async function mixerRect(guest) {
  const t = await windowTable(guest);
  const m = t.children.find((c) => c.cls === MIXER && c.vis);
  return m ? absoluteRect(t, m.lid) : null;
}

/** two clicks in a row on a guest px (a slow double-click: the engine reads the second press as a double-click) */
export async function slowDoubleClick(guest, gx, gy, { pressMs = 80, gapMs = 150, settleMs = 1200 } = {}) {
  const c = await guest.pointAt(gx, gy);
  await guest.move(c);
  for (const k of [1, 2]) {
    await guest.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: c.x, y: c.y, button: 'left', buttons: 1, clickCount: k, pointerType: 'mouse' });
    if (pressMs > 0) await sleep(pressMs);
    await guest.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c.x, y: c.y, button: 'left', buttons: 0, clickCount: k, pointerType: 'mouse' });
    if (gapMs > 0) await sleep(gapMs);
  }
  if (settleMs > 0) await sleep(settleMs);
}

/** the newest drop-down (the picker) after Slot 1 of Insert 1 is clicked; polls up to pollTimeoutMs and retries once on engine-idle focus slip */
export async function openSlotPicker(
  guest,
  {
    pollTimeoutMs = 3000,
    pollMs = 200,
    maxAttempts = 2,
    escapeDelayMs = 500,
    retryDelayMs = 300,
    doubleClickOpts,
  } = {},
) {
  await guest.focusDesktop();
  await guest.escape();
  if (escapeDelayMs > 0) await sleep(escapeDelayMs);
  await ensureMixer(guest);
  const r = await mixerRect(guest);
  if (!r) return { error: 'the Mixer (TFXForm) is not shown', pop: null };
  await slowDoubleClick(guest, r.x + Math.round(INSERT1.fx * r.w), r.y + Math.round(INSERT1.fy * r.h), doubleClickOpts);
  const slotX = r.x + Math.round(SLOT1.fx * r.w);
  const slotY = r.y + Math.round(SLOT1.fy * r.h);
  const attempts = Math.max(1, Number(maxAttempts) || 1);
  const pollStep = Math.max(1, Number(pollMs) || 200);
  let tried = 0;
  let lastOthers = [];
  let lastState = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    tried = attempt;
    const base = await openLids(guest);
    await guest.click(slotX, slotY);
    const deadline = Date.now() + pollTimeoutMs;
    for (;;) {
      const { pops, others } = await newWindows(guest, base);
      lastOthers = others;
      if (pops.length > 0) return { error: null, pop: pops.at(-1) };
      if (Date.now() >= deadline) break;
      await sleep(pollStep);
    }
    lastState = (await guest.state().catch(() => null))?.state ?? null;
    if (attempt < attempts && lastState === 'engine-idle') {
      await guest.focusDesktop();
      if (retryDelayMs > 0) await sleep(retryDelayMs);
      continue;
    }
    break;
  }
  const otherDesc = lastOthers.length
    ? lastOthers.map((w) => `${w.cls || '?'}(${JSON.stringify(w.title ?? '')})`).join(', ')
    : 'none';
  return {
    error: `no picker after ${tried} Slot 1 click(s) at (${slotX},${slotY}) mixer=${r.x},${r.y} ${r.w}x${r.h} state=${lastState ?? 'unknown'} others=[${otherDesc}]`,
    pop: null,
  };
}

/** opens the Plugin database from the picker (its item): the Browser shows Plugin database > Installed; returns whether the picker was there */
export async function openPluginDatabase(guest) {
  const { pop, error } = await openSlotPicker(guest);
  if (error || !pop) return { opened: false, error: error ?? 'no picker' };
  await guest.click(pop.x + DB_ITEM.dx, pop.y + DB_ITEM.dy);
  await sleep(2000);
  return { opened: true, error: null };
}

/**
 * the engine's lines about the Plugin database's Installed folder (the listings and the missing paths) in the page's engine log, from the page's start. The engine
 * writes the Installed listing once per page, at its first Plugin database open (Issue #1550: measured in the shard 1/11 log), so a scenario that starts later
 * does not see it in its own lines. A page made again has a log of its own.
 */
export async function databaseLines(guest) {
  const lines = await guest.ev(
    `window.__app.engineLog().filter((l) => /plugin database/i.test(l) || l.includes('enum-dir-entries:'))`,
  );
  return lines.filter((l) => DB_TEXT.test(l) || INSTALLED_UNDER.test(l) || ENUM_ENTRIES.test(l));
}

/** the number of names the Installed folder's listing returned (the largest enum-dir count of the lines); null when there is no listing */
export function installedCount(lines) {
  const counts = lines.map((l) => ENUM_INSTALLED.exec(l)).filter(Boolean).map((m) => Number(m[1]));
  return counts.length ? Math.max(...counts) : null;
}

/** the number of names the Installed folder's category folder (Effects or Generators) listed: sums the max enum-dir count of its Fruity/VST3 subfolders when present, or falls back to the category root listing; null when there is no listing */
export function categoryCount(lines, category) {
  const re = new RegExp(
    `enum-dir: (\\d+) ".*Plugin database\\\\Installed\\\\${category}\\\\(?:(Fruity|VST3)\\\\)?\\*\\.\\*"`,
    'i',
  );
  const bySub = new Map();
  let rootMax = null;
  for (const l of lines) {
    const m = re.exec(l);
    if (!m) continue;
    const n = Number(m[1]);
    if (m[2]) {
      const k = m[2].toLowerCase();
      bySub.set(k, Math.max(bySub.get(k) ?? 0, n));
    } else {
      rootMax = rootMax === null ? n : Math.max(rootMax, n);
    }
  }
  if (bySub.size > 0) return [...bySub.values()].reduce((a, b) => a + b, 0);
  return rootMax;
}

/** the plugin's entry in the Plugin database: true when the engine's lines or parsed `enum-dir-entries` under Installed name it */
export function databaseHas(lines, name) {
  if (!name) return false;
  if (lines.some((l) => l.includes(name) && DB_TEXT.test(l))) return true;
  return installedListings(lines).some((l) => l.entries.includes(name) || l.rawEntries.includes(name));
}

/** whether the Installed folder draws rows: the folder is selected (a click on its row) and opened (Right); the rows are drawn under it, so the picture there changes */
export async function installedRowsShown(guest) {
  const before = await pixelHashRegion(guest, INSTALLED_LIST);
  await guest.click(INSTALLED.x, INSTALLED.y);
  await sleep(400);
  await guest.key('ArrowRight', 'ArrowRight', 39);
  await sleep(1200);
  const after = await pixelHashRegion(guest, INSTALLED_LIST);
  return before !== after;
}

/** opens the Installed folder (its row: a click, then Right) in the Browser's Plugin database, and waits for its listing (Issue #1535) */
export async function openInstalled(guest) {
  await guest.click(INSTALLED.x, INSTALLED.y);
  await sleep(400);
  await guest.key('ArrowRight', 'ArrowRight', 39);
  await sleep(1500);
}

/** whether "Directory is empty!" is in the guest's memory (guestText). The engine's text table holds it whether or not the hint line shows it: a true here says nothing (Issue #1535) */
export async function hintSaysEmpty(guest) {
  return (await guestText(guest, ['Directory is empty!'])).best !== null;
}

/**
 * the place of a name's row in a list (guest px): the row index is the name's position in `order` (the listing's names in the engine's order), and y is the row's
 * centre with the first row's top at row.top and each row row.height tall. shown: the whole row lies in `area`. Null when the row is not measured (row is null), the
 * height is not positive, or the name is not in `order`.
 */
export function databaseRowPlace(order, name, row, area = INSTALLED_LIST) {
  if (!Array.isArray(order) || !row || !Number.isFinite(row.top) || !(row.height > 0)) return null;
  const index = order.indexOf(name);
  if (index < 0) return null;
  const top = row.top + index * row.height;
  return { index, y: top + row.height / 2, shown: top >= area.y && top + row.height <= area.y + area.h };
}

/** resolves the listing order, presence, and row place for `name` from `lines` and `row` (defaulting to INSTALLED_ROW), returning a fail-closed reason in `why` when not selectable */
export function resolveDatabaseRow(lines, name, { kind = null, row = INSTALLED_ROW, area = INSTALLED_LIST } = {}) {
  const order = installedOrder(lines, name, { kind });
  if (order === null) {
    return { order: null, listed: null, place: null, why: 'the listing\'s order is not in the page\'s log (no enum-dir-entries line)' };
  }
  if (!order.includes(name)) {
    return { order, listed: false, place: null, why: `${name} is not in the listing` };
  }
  if (row === null) {
    return { order, listed: true, place: null, why: 'INSTALLED_ROW is not measured (#1785)' };
  }
  const place = databaseRowPlace(order, name, row, area);
  if (!place) {
    return { order, listed: true, place: null, why: 'INSTALLED_ROW is invalid' };
  }
  if (!place.shown) {
    return { order, listed: true, place, why: 'the row lies outside the list area' };
  }
  return { order, listed: true, place, why: null };
}

/**
 * puts a plugin of the Plugin database into the selected Mixer insert (#1508): the picker's Plugin database item opens the Browser's Installed folder, and the
 * entry is chosen on its row. The rows are read from the picture, and the listing's order from `enum-dir-entries` (#2253). Returns { ok, notes, results }; results.count
 * is the listing (the page's log, Issue #1550), results.insert = { drawn, located } is the row stage (located: databaseRowPlace's place of the row, or null), and
 * results.window is written after the choice (null when there is none). The row is located only from the listing's order and the measured row (INSTALLED_ROW); otherwise ok is false and the notes say why.
 */
export async function insertFromDatabase(guest, name, { kind = null, row = INSTALLED_ROW } = {}) {
  const db = await openPluginDatabase(guest);
  const results = { count: null, named: { [name]: false }, insert: null, window: null };
  if (!db.opened) return { ok: false, notes: [`the picker did not open (${db.error})`], results };
  const rows = await installedRowsShown(guest);
  const lines = await databaseLines(guest);
  results.count = installedCount(lines);
  const resolved = resolveDatabaseRow(lines, name, { kind, row });
  results.named = { [name]: resolved.listed === null ? rows : rows && resolved.listed };
  results.insert = { drawn: rows, located: null };
  const listed = results.count === null ? 'no listing of Installed in the page\'s engine log (the listing is written once per page, at its first Plugin database open)' : `the Installed folder lists ${results.count} name(s) (the engine's enum-dir line)`;
  const notes = [listed, `the rows under Installed: ${rows ? 'drawn' : 'not drawn'}`];
  if (!rows) return { ok: false, notes: [...notes, `no entry for ${name} can be chosen: the Plugin database draws no row`], results };
  if (resolved.why !== null) {
    return { ok: false, notes: [...notes, `the row of ${name} is not located: ${resolved.why}`], results };
  }
  results.insert.located = resolved.place;
  await guest.click(INSTALLED_LIST.x + Math.round(INSTALLED_LIST.w / 2), resolved.place.y);
  await sleep(400);
  return { ok: true, notes: [...notes, `the row of ${name} is at index ${resolved.place.index} (y ${resolved.place.y}) and is chosen`], results };
}

/** the plugin's window in the window table (a top-level window or a child, by its title or caption naming the plugin); null when there is none */
export async function pluginWindow(guest, name) {
  const t = await windowTable(guest);
  const top = t.top.find((w) => w.title.includes(name));
  if (top) return { cls: top.cls, title: top.title, rect: { x: top.x, y: top.y, width: top.w, height: top.h } };
  const child = t.children.find((c) => c.vis && c.text.includes(name));
  if (child) { const r = absoluteRect(t, child.lid); return { cls: child.cls, title: child.text, rect: r }; }
  return null;
}

/** the audio's non-silent quanta while the output plays for `ms` (Space starts the play; the count is audio.detail().nonSilentQuanta) */
export async function nonSilentWhilePlaying(guest, ms) {
  const d0 = await guest.ev('window.__app.audio ? window.__app.audio.detail() : null');
  if (d0 === null) return { available: false, nonSilent: 0 };
  await guest.key('Space', ' ', 32);
  await sleep(ms);
  const d1 = await guest.ev('window.__app.audio ? window.__app.audio.detail() : null');
  await guest.key('Space', ' ', 32);
  return { available: true, nonSilent: d1.nonSilentQuanta - d0.nonSilentQuanta, quanta: d1.quantaWhilePlaying - d0.quantaWhilePlaying };
}

/**
 * the steps of a plugin (the scenario's run): the plugin is put into the insert from the Plugin database (insertFromDatabase: stops here when no entry can be
 * chosen); the window opens (by the plugin's name); a parameter changes (a drag inside the window: the picture's hash of the window changes); the audio is processed
 * (Generators: non-silent quanta while playing; Effects: the output's picture of the chain is not checked here, notes only); the engine stays engine-idle.
 * Returns { ok, engineState, notes, results }. The steps after the insertion run only when the entry was chosen, and the ones after the window only when the window opened.
 */
export async function pluginSteps(guest, { name, kind }) {
  const ins = await insertFromDatabase(guest, name, { kind });
  const notes = [...ins.notes];
  const results = { ...ins.results, window: null, param: null, audio: null, stop: null };
  if (!ins.ok) return { ok: false, engineState: (await guest.state())?.state ?? null, notes, results };
  const w = await pluginWindow(guest, name);
  results.window = w ? { cls: w.cls, title: w.title } : null;
  if (!w) {
    notes.push(`no window named ${name} after the entry was chosen`);
    return { ok: false, engineState: (await guest.state())?.state ?? null, notes, results };
  }
  const cx = w.rect.x + Math.round(w.rect.width * 0.3), cy = w.rect.y + Math.round(w.rect.height * 0.5);
  const before = await pixelHashRegion(guest, { x: w.rect.x, y: w.rect.y, w: w.rect.width, h: w.rect.height });
  await guest.drag({ x: cx, y: cy }, { x: cx, y: cy - 40 }, 10);
  await sleep(600);
  const after = await pixelHashRegion(guest, { x: w.rect.x, y: w.rect.y, w: w.rect.width, h: w.rect.height });
  results.param = { changed: before !== after };
  const audio = await nonSilentWhilePlaying(guest, 2000);
  results.audio = audio;
  if (kind === 'generators') notes.push(`non-silent quanta while playing: ${audio.nonSilent}`);
  const state = (await guest.state())?.state ?? null;
  results.stop = { engineState: state };
  const audioOk = kind === 'generators' ? audio.nonSilent > 0 : true;
  return { ok: results.param.changed && audioOk && state === 'engine-idle', engineState: state, notes, results };
}

/** the picture of a plugin's window position at the display (the window is in the desktop): used by the position scenarios */
export async function pluginInDesktop(guest, name) {
  const w = await pluginWindow(guest, name);
  if (!w) return { inside: false, notes: [`no window named ${name}`] };
  const d = await guest.desk();
  const inside = w.rect.x >= 0 && w.rect.y >= 0 && w.rect.x + w.rect.width <= d.gw && w.rect.y + w.rect.height <= d.gh;
  return { inside, notes: [`${w.cls} at ${w.rect.x},${w.rect.y} ${w.rect.width}x${w.rect.height} (desktop ${d.gw}x${d.gh})`] };
}

/** the scenario source of one plugin (the generated file's text): the same shape for every plugin; the names and the marks are the only parts that differ */
export function builtinSource({ id, slug, name, kind, mark, dll, covers }) {
  const cov = covers.map((c) => `'${c}'`).join(', ');
  return `// ${id}: ${name} (${kind}, ${dll}) - a generated scenario (tools/e2e/scenarios/plugins/_generate.mjs from features/generated/plugins.tsv and pm-work/created-issues.tsv). Do not edit by hand.
import { defineScenario } from '../../lib/scenario.mjs';
import { pluginSteps } from '../../lib/plugins.mjs';

export default defineScenario({
  id: '${id}',
  covers: [${cov}],
  expectFail: ${mark === null ? 'null' : `'${mark}'`},
  async run({ guest }) {
    return pluginSteps(guest, { name: ${JSON.stringify(name)}, kind: '${kind}' });
  },
});
`;
}

/** the position scenario's source: the plugin is put into the insert from the Plugin database, and its window lies inside the desktop at the display's DPR (the random DPR is added by displays) */
export function positionSource({ id, name, mark, covers }) {
  const cov = covers.map((c) => `'${c}'`).join(', ');
  return `// ${id}: the window of ${name} lies inside the desktop, after the plugin is put into Mixer Insert 1 from the Plugin database (the display's DPR may be random: the guest picture is the same size). A generated scenario. Do not edit by hand.
import { defineScenario } from '../../lib/scenario.mjs';
import { insertFromDatabase, pluginInDesktop } from '../../lib/plugins.mjs';

export default defineScenario({
  id: '${id}',
  covers: [${cov}],
  displays: ['4k-dpr1', '4k-random'],
  expectFail: ${mark === null ? 'null' : `'${mark}'`},
  async run({ guest }) {
    const ins = await insertFromDatabase(guest, ${JSON.stringify(name)});
    if (!ins.ok) return { ok: false, engineState: (await guest.state())?.state ?? null, notes: ins.notes, results: ins.results };
    const r = await pluginInDesktop(guest, ${JSON.stringify(name)});
    return { ok: r.inside, engineState: (await guest.state())?.state ?? null, notes: [...ins.notes, ...r.notes], results: ins.results };
  },
});
`;
}
