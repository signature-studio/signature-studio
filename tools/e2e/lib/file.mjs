// The file area's steps (Issue #1488): a project file given to the open box (Ctrl+O, File > Open, an Import), the files the engine wrote (Save, Save new version, Export:
// `window.__app.saved`, the page's list of the written files with their names and sizes), the trial window that a Save or an Export brings up (TInAppShopForm), a drop
// of a file onto the desktop, and the engine's log since a mark. The data files are the installer's, in the bundle's host resources (lift/out-app/host/resources);
// the names are the installer's (inputs/installer-files.tsv). The save and the export are checked by what the engine wrote, not by the browser's download.
import path from 'node:path';
import { EV_NEW_CHAN, EV_PLUGIN_NAME, generatorPluginsOf, insertPluginsOf, nameOf, parseFlp } from '../../plugin-run/flp.mjs';
import { clearProblems, clickElement, clickRow, MISSING_PLUGINS, openProjectFile, sleep, uploadToWindow, WINDOW, waitListing } from './flow.mjs';
import { closeNew, guestText, MAIN_FORM, menuPath, openLids, newWindows, persist, windowTable } from './common.mjs';

export { clickElement };
export const SHOP = 'TInAppShopForm';
const EV_NOTE_DATA = 224;

/** the title of the main form in the window table (the project's title), or null */
export async function mainTitle(guest) {
  const t = await windowTable(guest).catch(() => null);
  const main = t ? t.top.find((w) => w.cls === MAIN_FORM) : null;
  return main ? main.title : null;
}

/** the missing-plugins form (TMissingPluginsForm, "Problems loading the project") that some demos bring: it takes the keys, so it is answered (flow.mjs clearProblems), and it is watched for `settleMs` more */
export function clearMissingPlugins(guest, settleMs = 3000) {
  return clearProblems(guest, { settleMs });
}
/** the absolute path of an installer file (`Data\Templates\...` as in inputs/installer-files.tsv) in the host resources of the bundle */
export function dataPath(repo, rel) {
  return path.join(repo, 'lift', 'out-app', 'host', 'resources', ...String(rel).split('\\'));
}

/** the engine's log lines from `from` on (the page keeps them; a scenario marks its start with the length) */
export async function logSince(guest, from) {
  return guest.ev(`window.__app.engineLog().slice(${Number(from)})`).catch(() => []);
}

const WRITE_MARKER_RE = /finished writing a file/i;
const FILE_BASENAME_RE = /^[^/\\:*?"<>|]+\.[A-Za-z][A-Za-z0-9]{1,7}$/;
const PAGE_LOG_TAIL_WINDOW = 64;

function extractBasename(candidate) {
  const cleaned = String(candidate ?? '').trim().replace(/^[[(<{]+/, '').replace(/[,;.)\]}>]+$/, '');
  if (!cleaned) return null;
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  const base = parts[parts.length - 1] ?? '';
  if (!FILE_BASENAME_RE.test(base)) return null;
  const stem = base.slice(0, base.lastIndexOf('.'));
  if (!stem || /^\.+$/.test(stem)) return null;
  return base;
}

/**
 * extract a filename (basename with extension) from a `finished writing a file` pageLog line, or null when no filename is present.
 * Note: app/src/main.ts logs `finished writing a file (N bytes)` without a filename, so this returns null on those lines and writtenCase
 * treats unnamed pageLog fallback entries as size-only (allowed only when `ext === null`, failing closed for `ext !== null`).
 */
export function parsePageWriteName(line) {
  const s = String(line ?? '');
  const m = WRITE_MARKER_RE.exec(s);
  if (!m) return null;
  const tail = s.slice(m.index + m[0].length);
  for (const qm of tail.matchAll(/(["'])([^"'\r\n]+)\1/g)) {
    const hit = extractBasename(qm[2]);
    if (hit) return hit;
  }
  for (const tok of tail.split(/\s+/)) {
    const hit = extractBasename(tok);
    if (hit) return hit;
  }
  return null;
}

/** current number of lines in the page log (window.__app.pageLog()), captured before a save/export action */
export async function pageLogLength(guest) {
  const n = await guest.ev('window.__app && window.__app.pageLog ? window.__app.pageLog().length : 0').catch(() => 0);
  return Number.isFinite(Number(n)) && Number(n) > 0 ? Math.floor(Number(n)) : 0;
}

/**
 * capture a pageLog baseline (`{ length, tail }`) before a save/export action.
 * Using the pre-action tail fingerprint keeps post-action slicing accurate even when app/src/main.ts
 * hits PAGE_LOG_LIMIT (5000) and splices old entries off the front of pageLogLines.
 */
export async function capturePageLogBaseline(guest) {
  const raw = await guest.ev('window.__app && window.__app.pageLog ? window.__app.pageLog() : []').catch(() => []);
  const lines = Array.isArray(raw) ? raw : [];
  return {
    length: lines.length,
    tail: lines.slice(-PAGE_LOG_TAIL_WINDOW),
  };
}

/** slice `lines` to entries appended after `from` (either a numeric index or a `{ length, tail }` baseline safe across PAGE_LOG_LIMIT rollover) */
export function slicePageLogSince(lines, from = 0) {
  const arr = Array.isArray(lines) ? lines : [];
  if (from && typeof from === 'object' && Array.isArray(from.tail)) {
    const tail = from.tail;
    const baseLen = Number.isFinite(Number(from.length)) && Number(from.length) > 0 ? Math.floor(Number(from.length)) : 0;
    if (baseLen === 0 || tail.length === 0) return arr;
    const matchesAtEnd = (endIdx) => {
      const startIdx = endIdx - tail.length;
      if (startIdx < 0) return false;
      for (let i = 0; i < tail.length; i++) {
        if (arr[startIdx + i] !== tail[i]) return false;
      }
      return true;
    };
    if (arr.length >= baseLen && matchesAtEnd(baseLen)) {
      return arr.slice(baseLen);
    }
    for (let endIdx = arr.length; endIdx >= tail.length; endIdx--) {
      if (matchesAtEnd(endIdx)) {
        return arr.slice(endIdx);
      }
    }
    return arr;
  }
  const start = Number.isFinite(Number(from)) && Number(from) > 0 ? Math.floor(Number(from)) : 0;
  return arr.slice(start);
}

/** the page log lines after `fromIndex` (number or `capturePageLogBaseline` object) that say the engine finished writing a file */
export async function pageWrites(guest, fromIndex = 0) {
  const raw = await guest.ev('window.__app && window.__app.pageLog ? window.__app.pageLog() : []');
  const lines = slicePageLogSince(raw, fromIndex);
  return lines.filter((l) => typeof l === 'string' && /finished writing a file/.test(l)).map((l) => {
    const m = /\((\d+) bytes\)/.exec(l);
    return { size: m ? Number(m[1]) : 0, name: parsePageWriteName(l), line: l.slice(0, 160) };
  });
}

/** the files the engine wrote so far (the page's list): { name, guestPath, size, at, opfsPath } */
export async function savedFiles(guest) {
  const list = await guest.ev(
    "window.__app && window.__app.saved ? window.__app.saved.map((f) => ({ name: f.name, guestPath: f.guestPath, size: f.size, at: f.at ?? null, opfsPath: f.opfsPath ?? null })) : []",
  );
  return Array.isArray(list) ? list : [];
}

/** entries in `after` that were newly appended or updated in-place (newer timestamp or changed metadata) relative to `before` */
export function diffSavedFiles(before, after) {
  const prev = Array.isArray(before) ? before : [];
  const curr = Array.isArray(after) ? after : [];
  const fresh = [];
  for (let i = 0; i < curr.length; i++) {
    if (i >= prev.length) {
      fresh.push(curr[i]);
      continue;
    }
    const b = prev[i];
    const a = curr[i];
    const newerAt = typeof a?.at === 'number' && (typeof b?.at !== 'number' || a.at > b.at);
    const changedMeta =
      a?.name !== b?.name ||
      a?.guestPath !== b?.guestPath ||
      a?.size !== b?.size ||
      (a?.opfsPath ?? null) !== (b?.opfsPath ?? null);
    if (newerAt || changedMeta) fresh.push(a);
  }
  return fresh;
}

/** the engine's Open / Save window is up (the page's file manager in selection mode, Issue #1519): waits for it; returns 'explorer' | null */
export async function waitBox(guest, ms = 40000) {
  const t0 = Date.now();
  let box = null;
  while (!box && Date.now() - t0 < ms) {
    box = await guest.ev(WINDOW);
    if (!box) await sleep(500);
  }
  return box;
}

/**
 * the files (or a folder) given to the engine's Open window: each is uploaded into the window's list; the first `choose` of them (all by default) are chosen (the first is clicked, the others added with Ctrl),
 * and Open is pressed. `gone` is true when the window closed after the answer (the engine took it); false when the window stays (the window refused the choice, e.g. a folder).
 */
export async function giveFiles(guest, cdp, files, { choose = files.length } = {}) {
  const box = await waitBox(guest);
  if (box !== 'explorer') return { box, given: false };
  await waitListing(guest);
  await uploadToWindow(guest, cdp, files);
  for (let i = 0; i < choose; i++) await clickRow(guest, path.basename(files[i]), { ctrl: i > 0 });
  await clickElement(guest, '#fx-ok');
  const t0 = Date.now();
  while ((await guest.ev(WINDOW)) !== null && Date.now() - t0 < 15000) await sleep(500);
  return { box, given: true, gone: (await guest.ev(WINDOW)) === null, uploaded: files.length, chosen: choose };
}

/**
 * a project file given to the open box (Ctrl+O, the file answered in the box). The project is open when the engine is idle and the title has changed or the
 * engine logged the file's name. Returns the facts: `opened` is the judge's.
 */
export async function openDataFile(ctx, abs, ms = 150000) {
  const { guest, cdp, log } = ctx;
  await clearMissingPlugins(guest);
  const before = { title: await mainTitle(guest) };
  const logStart = (await guest.ev('window.__app.engineLog().length').catch(() => 0)) ?? 0;
  let box = null;
  try {
    box = await openProjectFile(guest, cdp, abs, log);
  } catch (e) {
    const windows = (await guest.windows().catch(() => [])).map((w) => `${w.cls}|${w.title}`).slice(0, 10);
    return { box: null, opened: false, state: (await guest.state())?.state ?? null, title: null, titleBefore: before?.title ?? null, logHit: null, boxLeft: null, boxTitle: null, mainForm: null, problemsAnswers: 0, error: `${String(e?.message ?? e).slice(0, 200)}; windows ${JSON.stringify(windows)}` };
  }
  return waitOpened(guest, { box, name: path.basename(abs), before, logStart, ms });
}

/** waits until the project is open (see openDataFile), or the engine stopped, or the limit. The Problems box's answers (problemsAnswers) and what is left of it (boxLeft, boxTitle) and the main form (mainForm) are the facts of the judge */
export async function waitOpened(guest, { box, name, before, logStart, ms }) {
  const t0 = Date.now();
  let hit = null;
  let st = null;
  let answers = 0;
  while (Date.now() - t0 < ms) {
    st = await guest.state().catch(() => null);
    if (st && (st.state === 'error' || st.state === 'exited')) break;
    const lines = await logSince(guest, logStart);
    hit = lines.find((l) => l.includes(name)) ?? hit;
    if (st && st.state === 'engine-idle' && (st.title !== before?.title || hit !== null) && Date.now() - t0 > 2500) break;
    answers += await clearProblems(guest);
    await sleep(500);
  }
  await sleep(1500);
  answers += await clearProblems(guest);
  answers += await clearMissingPlugins(guest);
  const end = (await guest.state().catch(() => null)) ?? { state: 'unreadable', title: null };
  // the title is the main form's (the table's), not the page's: while the Problems box is up the page's title is the box's
  const table = await windowTable(guest).catch(() => null);
  const main = table ? table.top.find((w) => w.cls === MAIN_FORM) : null;
  const problems = table ? table.top.find((w) => w.cls === MISSING_PLUGINS) : null;
  const title = main ? main.title : end.title;
  const boxLeft = table ? !!problems : false;
  const changed = title !== (before?.title ?? null);
  return {
    box, opened: end.state === 'engine-idle' && !boxLeft && (changed || hit !== null), state: end.state, title, titleBefore: before?.title ?? null,
    titleChanged: changed, logHit: hit, boxLeft, boxTitle: problems ? problems.title : null, mainForm: table ? !!main : null, mainTitle: main ? main.title : null,
    pageTitle: end.title ?? null, problemsAnswers: answers, error: null, waitedMs: Date.now() - t0,
  };
}

/** the facts of an opening for a note: the Problems box (its answers, and whether it is left and its title), the main form (its title, or none), and the error when the opening threw */
export function openFacts(r) {
  const box = r.boxLeft === null ? 'box unread' : r.boxLeft ? `box left "${r.boxTitle}"` : 'no box left';
  const main = r.mainForm === null ? 'main form unread' : r.mainForm ? `main form title "${r.mainTitle}"` : 'no main form';
  return `problems answered ${r.problemsAnswers ?? 0}, ${box}, ${main}${r.error ? `; error ${r.error}` : ''}`;
}

/** Ctrl+O, then the files given to the box (several files, or a folder): the facts of what the box did */
export async function openFilesAtOnce(ctx, files, { choose = files.length } = {}) {
  const { guest, cdp } = ctx;
  await clearProblems(guest);
  await clearMissingPlugins(guest);
  const before = { title: await mainTitle(guest) };
  const logStart = (await guest.ev('window.__app.engineLog().length').catch(() => 0)) ?? 0;
  await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true });
  await guest.focusDesktop();
  await guest.ctrl('KeyO', 'o', 79);
  let given = null;
  try {
    given = await giveFiles(guest, cdp, files, { choose });
  } catch (e) {
    return { box: null, given: false, opened: false, state: (await guest.state())?.state ?? null, title: null, error: String(e?.message ?? e).slice(0, 300) };
  }
  if (given.given && given.gone === false) {
    // the window stays: it refused the choice (a folder, or several files for one choice); it is left to the caller to close it
    const st = (await guest.state().catch(() => null)) ?? { state: null };
    return { box: given.box, given: true, gone: false, refused: true, opened: false, state: st.state, title: null, titleBefore: before.title, files: files.length };
  }
  const end = await waitOpened(guest, { box: given.box, name: path.basename(files[0]), before, logStart, ms: 120000 });
  return { ...end, given: given.given, gone: given.gone ?? null, files: files.length, chosen: choose };
}

/** the trial window (TInAppShopForm) that a Save or an Export brings up is closed with Escape when it is there */
async function closeShop(guest) {
  const w = (await guest.windows()).find((x) => x.cls === SHOP);
  if (!w) return false;
  await guest.focusDesktop();
  await guest.escape();
  await sleep(500);
  return true;
}

/**
 * an action that makes the engine write a file (Save, Save new version, Export): baselines `saved` and `pageLog` before the action runs; the trial window is closed when it
 * comes; waits for a fresh saved entry (new count or updated timestamp/metadata); then closes windows the action left. Returns only post-action saved entries and pageWrites.
 */
export async function writeAndWait(ctx, action, ms = 40000, { pollMs = 500, settleMs = 800 } = {}) {
  const { guest } = ctx;
  const base = await openLids(guest);
  const before = await savedFiles(guest);
  const pageLogBaseline = await capturePageLogBaseline(guest);
  let id = null;
  let error = null;
  try {
    id = await action();
  } catch (e) {
    error = String(e?.message ?? e).slice(0, 300);
  }
  const t0 = Date.now();
  let shop = false;
  let fresh = [];
  while (!error && Date.now() - t0 < ms) {
    if (await closeShop(guest)) shop = true;
    fresh = diffSavedFiles(before, await savedFiles(guest));
    if (fresh.length > 0) break;
    await sleep(pollMs);
  }
  if (settleMs > 0) await sleep(settleMs);
  if (await closeShop(guest)) shop = true;
  if (!error) fresh = diffSavedFiles(before, await savedFiles(guest));
  const freshPageWrites = error ? [] : await pageWrites(guest, pageLogBaseline);
  const left = await closeNew(guest, base);
  return { id, error, shop, saved: fresh, pageWrites: freshPageWrites, pageLogStart: pageLogBaseline.length, waitedMs: Date.now() - t0, leftOpen: left.length };
}

/** the Save of the project by its key (Ctrl+S) or by the menu item: the trial window closes and the engine's written file is listed */
export async function saveByKey(ctx) {
  const { guest } = ctx;
  return writeAndWait(ctx, async () => {
    await guest.focusDesktop();
    await guest.ctrl('KeyS', 's', 83);
    return 'ctrl-s';
  });
}

/** a drop of a file onto the desktop at a guest pixel: CDP's drag (dragEnter, dragOver, drop) with the file's path */
export async function dropFile(guest, abs, gx, gy) {
  const p = await guest.pointAt(gx, gy);
  const data = { items: [], files: [abs], dragOperationsMask: 1 };
  await guest.send('Input.setInterceptDrags', { enabled: true }).catch(() => {});
  await guest.send('Input.dispatchDragEvent', { type: 'dragEnter', x: p.x, y: p.y, data });
  await sleep(150);
  await guest.send('Input.dispatchDragEvent', { type: 'dragOver', x: p.x, y: p.y, data });
  await sleep(150);
  await guest.send('Input.dispatchDragEvent', { type: 'drop', x: p.x, y: p.y, data });
  await sleep(300);
  await guest.send('Input.setInterceptDrags', { enabled: false }).catch(() => {});
}

/** the engine's Open or Save dialog is on the page (the file manager in selection mode): its state, and the number of its dialogs so far */
export async function dialogState(guest) {
  return guest.ev("window.__app && window.__app.fileDlg ? { open: window.__app.fileDlg.open, asked: window.__app.fileDlg.history.length } : { open: false, asked: 0 }");
}

/** the new top-level windows since the baseline, as `cls|title` (for the notes) */
export async function freshTitles(guest, base) {
  const nw = await newWindows(guest, base);
  return nw.all.filter((w) => !base.has(w.lid)).map((w) => `${w.cls}|${w.title}`);
}

function hasExpectedExt(name, ext) {
  if (ext === null || ext === undefined) return true;
  if (typeof name !== 'string' || name.length === 0) return false;
  return name.toLowerCase().endsWith(String(ext).toLowerCase());
}

/** a save or an export by an action (the menu or the key): judged strictly by files written during this action; size > 0 and extension matches `ext` (or any when `ext` is null) */
export async function writtenCase(ctx, action, ext = null, opts = {}) {
  const { ms = 40000, pollMs = 500, settleMs = 800 } = opts;
  const r = await writeAndWait(ctx, action, ms, { pollMs, settleMs });
  const pw = r.pageWrites ?? [];
  const wantExt = ext === null || ext === undefined ? null : String(ext).toLowerCase();

  let f = null;
  let extMatched = false;
  if (r.saved.length > 0) {
    const matched = r.saved.find((x) => x.size > 0 && hasExpectedExt(x.name, wantExt));
    f = matched ?? r.saved[0];
    extMatched = hasExpectedExt(f.name, wantExt);
  } else if (pw.length > 0) {
    const matched = pw.find((w) => w.size > 0 && (wantExt === null || hasExpectedExt(w.name, wantExt)));
    const picked = matched ?? pw[0];
    f = { name: picked.name, size: picked.size, line: picked.line, fromPageLog: true };
    extMatched = wantExt === null || hasExpectedExt(picked.name, wantExt);
  }

  const ok = r.error === null && f !== null && f.size > 0 && extMatched;
  const state = (await ctx.guest.state())?.state ?? null;
  const displayName = f ? (f.name ?? f.line ?? '(unnamed)') : null;
  const what = f ? `${displayName} ${f.size} B` : 'no file listed';
  return {
    ok,
    state,
    file: f,
    saved: r.saved,
    pageWrites: pw,
    notes: [`${what} (${r.id ?? r.error}; waited ${r.waitedMs} ms; trial window ${r.shop}; windows left open ${r.leftOpen}; listed ${r.saved.length}; pageWrites ${pw.length})`],
  };
}

/** an item of File > Export by its index in the sub-menu (from 0: Wave file is 0) */
export function exportCase(ctx, index, ext) {
  return writtenCase(ctx, () => menuPath(ctx.guest, ['File', '#9', `#${index}`]), ext);
}

/** read raw bytes of a saved file from browser storage (window.__app.readSaved or OPFS guestPath), or null when unavailable */
export async function readSavedBytes(guest, file) {
  if (!file) return null;
  const opfsPath = typeof file.opfsPath === 'string' && file.opfsPath.length > 0 ? file.opfsPath : null;
  const guestPath = typeof file.guestPath === 'string' && file.guestPath.length > 0 ? file.guestPath : null;
  if (!opfsPath && !guestPath) return null;
  const b64 = await guest.ev(`(async () => {
    const toB64 = (buf) => {
      const u = new Uint8Array(buf);
      let s = '';
      for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
      return btoa(s);
    };
    const op = ${JSON.stringify(opfsPath)};
    if (op && window.__app && typeof window.__app.readSaved === 'function') {
      try { return toB64(await window.__app.readSaved(op)); } catch {}
    }
    const gp = ${JSON.stringify(guestPath)};
    if (gp && /^[Cc]:\\\\/.test(gp) && navigator.storage && typeof navigator.storage.getDirectory === 'function') {
      const parts = gp.slice(3).split('\\\\').filter(Boolean);
      if (parts.length > 0) {
        try {
          let dir = await navigator.storage.getDirectory();
          for (let i = 0; i < parts.length - 1; i++) dir = await dir.getDirectoryHandle(parts[i]);
          const f = await (await dir.getFileHandle(parts[parts.length - 1])).getFile();
          return toB64(await f.arrayBuffer());
        } catch {}
      }
    }
    return null;
  })()`).catch(() => null);
  if (typeof b64 !== 'string' || b64.length === 0) return null;
  return Buffer.from(b64, 'base64');
}

/** parse and summarize a saved .flp binary buffer: validates FLhd + FLdt chunks and extracts channels, notes, and plugin names */
export function inspectFlpBuffer(raw) {
  const empty = { valid: false, reason: 'missing .flp bytes', magic: null, size: 0, format: null, headerChannels: null, ppq: null, eventCount: 0, channels: 0, plugins: [], generatorPlugins: [], insertPlugins: [], noteBlocks: 0, noteBytes: 0 };
  if (!raw || typeof raw.length !== 'number') return empty;
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const magic = buf.length >= 4 ? buf.toString('latin1', 0, 4) : null;
  if (buf.length < 14 || magic !== 'FLhd') {
    return { ...empty, reason: `invalid FLhd header (size ${buf.length}, magic ${JSON.stringify(magic)})`, magic, size: buf.length };
  }
  try {
    const headLen = buf.readUInt32LE(4);
    const parsed = parseFlp(buf);
    const format = headLen >= 6 ? buf.readInt16LE(8) : null;
    const headerChannels = headLen >= 6 ? buf.readUInt16LE(10) : null;
    const ppq = headLen >= 6 ? buf.readUInt16LE(12) : null;
    let channels = 0;
    let noteBlocks = 0;
    let noteBytes = 0;
    const plugins = [];
    for (const ev of parsed.events) {
      if (ev.id === EV_NEW_CHAN) channels++;
      else if (ev.id === EV_NOTE_DATA) { noteBlocks++; noteBytes += ev.data.length; }
      else if (ev.id === EV_PLUGIN_NAME) {
        const name = nameOf(ev.data);
        if (name) plugins.push(name);
      }
    }
    const generatorPlugins = generatorPluginsOf(parsed.events).map((i) => nameOf(parsed.events[i].data)).filter(Boolean);
    const insertPlugins = insertPluginsOf(parsed.events).map((i) => nameOf(parsed.events[i].data)).filter(Boolean);
    return {
      valid: true,
      reason: null,
      magic,
      size: buf.length,
      format,
      headerChannels,
      ppq,
      eventCount: parsed.events.length,
      channels,
      plugins,
      generatorPlugins,
      insertPlugins,
      noteBlocks,
      noteBytes,
    };
  } catch (e) {
    return { ...empty, reason: String(e?.message ?? e).slice(0, 200), magic, size: buf.length };
  }
}

/**
 * compare two inspected .flp structures for exact equality of channels, note blocks/bytes, and sorted plugin names;
 * fails closed if either snapshot is missing or invalid.
 */
export function compareFlpStructure(expected, actual) {
  const diffs = [];
  if (!expected?.valid) diffs.push(`expected .flp invalid: ${expected?.reason ?? 'missing'}`);
  if (!actual?.valid) diffs.push(`saved .flp invalid: ${actual?.reason ?? 'missing'}`);
  if (diffs.length > 0) return { ok: false, diffs };
  if (expected.channels !== actual.channels) diffs.push(`channels: expected ${expected.channels}, got ${actual.channels}`);
  if (expected.noteBlocks !== actual.noteBlocks) diffs.push(`noteBlocks: expected ${expected.noteBlocks}, got ${actual.noteBlocks}`);
  if (expected.noteBytes !== actual.noteBytes) diffs.push(`noteBytes: expected ${expected.noteBytes}, got ${actual.noteBytes}`);
  const expPlugins = [...(expected.plugins ?? [])].sort();
  const actPlugins = [...(actual.plugins ?? [])].sort();
  if (expPlugins.length !== actPlugins.length || expPlugins.some((p, i) => p !== actPlugins[i])) {
    diffs.push(`plugins: expected ${JSON.stringify(expPlugins)}, got ${JSON.stringify(actPlugins)}`);
  }
  return { ok: diffs.length === 0, diffs };
}

/** capture a live project snapshot (engine state, main form title, top-level windows, and optional parsed .flp structure) */
export async function readProjectSnapshot(guest, opts = {}) {
  const st = (await guest.state().catch(() => null)) ?? { state: null, title: null };
  const table = await windowTable(guest).catch(() => null);
  const top = table?.top ?? [];
  const main = top.find((w) => w.cls === MAIN_FORM) ?? null;
  const snap = {
    state: st.state ?? null,
    title: main ? main.title : (st.title ?? null),
    hasMainForm: main !== null,
    windows: top.map((w) => ({ cls: w.cls, title: w.title })),
  };
  if (Object.prototype.hasOwnProperty.call(opts, 'flp')) snap.flp = opts.flp;
  return snap;
}

/**
 * verify a saved .flp file's binary structure and reload round-trip state:
 * 1) validates saved .flp bytes (non-empty, valid FLhd/FLdt; fails closed on missing/invalid structural baseline when `beforeSnapshot` provides `flp` or `requireStructureComparison` is true),
 * 2) reloads via `reload` (or `persist(page, guest)`) and strictly requires `reloaded.opened === true`, `engine-idle`, main form presence, and either guest-memory match (`checkGuestText: true`) or main title match (`checkGuestText: false`).
 */
export async function verifyReloadedProject(
  ctx,
  savedFile,
  beforeSnapshot = null,
  { reload = null, flpBytes = null, expectedStem = null, checkGuestText = false, requireStructureComparison = false } = {},
) {
  const { guest, page } = ctx;
  const reasons = [];

  const rawBytes = flpBytes ?? (await readSavedBytes(guest, savedFile));
  const flp = inspectFlpBuffer(rawBytes);
  if (!flp.valid || flp.size <= 0) reasons.push(flp.reason ?? 'invalid saved .flp');

  const hasBaselineFlpProp =
    beforeSnapshot !== null &&
    beforeSnapshot !== undefined &&
    Object.prototype.hasOwnProperty.call(beforeSnapshot, 'flp') &&
    beforeSnapshot.flp !== undefined;
  let structure = null;
  if (requireStructureComparison || hasBaselineFlpProp) {
    structure = compareFlpStructure(beforeSnapshot?.flp ?? null, flp);
    if (!structure.ok) reasons.push(...structure.diffs);
  }

  let reloaded = null;
  if (typeof reload === 'function') {
    reloaded = await reload(ctx);
  } else if (page) {
    reloaded = await persist(page, guest);
  } else {
    reasons.push('no reload function or page available');
  }

  const after = await readProjectSnapshot(guest);
  const openedOk = reloaded?.opened === true;
  if (!openedOk) reasons.push(`reload did not open (opened ${String(reloaded?.opened)}, state ${reloaded?.state ?? after.state})`);
  if (after.state !== 'engine-idle') reasons.push(`reloaded state ${after.state} !== engine-idle`);
  if (!after.hasMainForm) reasons.push('main form missing after reload');

  const stem = expectedStem ?? (typeof savedFile?.name === 'string' ? savedFile.name.replace(/\.flp$/i, '') : null);
  const titleMatches = stem
    ? typeof after.title === 'string' && after.title.toLowerCase().includes(stem.toLowerCase())
    : Boolean(beforeSnapshot?.title && after.title === beforeSnapshot.title);
  let guestTextLines = null;
  if (checkGuestText) {
    if (!stem) {
      reasons.push('missing saved project stem for guest-memory check');
    } else {
      const t = await guestText(guest, [stem], 0).catch(() => ({ lines: [] }));
      guestTextLines = Array.isArray(t?.lines) ? t.lines.length : 0;
      if (guestTextLines <= 0) {
        reasons.push(`saved project stem "${stem}" not found in guest memory after reload (0 lines)`);
      }
    }
  } else if (!titleMatches) {
    reasons.push(`reloaded project title "${after.title ?? ''}" did not match stem "${stem ?? ''}" or before title "${beforeSnapshot?.title ?? ''}"`);
  }

  const ok = reasons.length === 0;
  const note = `saved ${savedFile?.name ?? '(none)'} (${flp.size} B, magic ${flp.magic ?? 'none'}, valid ${flp.valid}, ch ${flp.channels}, plugins ${flp.plugins.length}, noteBytes ${flp.noteBytes}); reload state ${after.state}, opened ${String(reloaded?.opened)}, mainForm ${after.hasMainForm}, title "${after.title ?? ''}"${guestTextLines !== null ? `, guestText ${guestTextLines}` : ''}${reasons.length > 0 ? `; diffs: ${reasons.join('; ')}` : ''}`;
  return {
    ok,
    state: after.state,
    flp,
    structure,
    before: beforeSnapshot,
    after,
    reloaded,
    guestTextLines,
    reasons,
    notes: [note],
  };
}
