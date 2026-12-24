#!/usr/bin/env node
// tools/plugin-run/run.mjs <absolute path to the bundle directory raw/<name>> <plugin name> [<plugin name> ...] [--scene c|d|auto] [--require-audio|--allow-silent] > plugin-run.jsonl   (Issue #1371; scenes Issue #1524; instruments Issue #1553; generator audio verification GHS-08/PIN-05)
// The effect and instrument plug-ins named. A name is a folder of lift/plugins/<name>/ (case, spaces and hyphens do not count: "Fruity Balance" is "fruity-balance", "Sytrus" is "sytrus").
// Every main DLL of the folder (role 本体, key effects.* or generators.*) is checked, one headless Chrome launch per DLL and scene (a new profile, as tools/delivery-split/measure.mjs):
//   1. the engine is idle (the page's state engine-idle); elapsedMs is the page's idle mark (ms since the navigation), the same clock as tools/delivery-split/measure.mjs;
//   2. the scene asks the guest for the plug-in:
//      scene (c): a project that names it. The candidates are the .flp files whose text holds the plug-in's name at a name boundary, as UTF-16LE or as ASCII (the internal name, the event 201 of a project):
//      the characters before and after the name are not ASCII letters or digits, and a space after the name is not a boundary when a letter or digit follows it: "Fruity Delay Bank" and "Fruity Delay 2" are not "Fruity Delay".
//      They are ordered by root (host-extra/resources first, then host/resources), then by the number of other effect plug-ins they name (fewer first, Issue #1537), then by size (the smaller first), and at most 5 are tried, one launch each; the first that asks for the plug-in is kept.
//      scene (d): a project made from a template (Data/Templates under the roots, plus Data/Demo projects fallback for channel rack generators):
//      for effects.* the first template with 1 native mixer insert plug-in (else the first match in path order) has its first mixer insert plug-in renamed (keeping EV_NEW_PLUGIN 212 intact and stripping foreign EV_PLUGIN_PARAMS 213);
//      for generators.* templates (then Data/Demo projects fallback) are sorted by fewest native channel rack generator plug-ins then smallest size, the first generator plug-in is renamed/replaced the same way, and an isolated Pattern Mode pattern with real EV_NOTE_DATA (224) MIDI notes targeting ONLY that channel's EV_NEW_CHAN ID is written (tools/plugin-run/flp.mjs) so synthesizers produce real audio with zero notes sent to other channels;
//      for external VST3 plug-ins (`VST3\<Name>.vst3`), the corresponding Fruity Wrapper preset (`Installed/{Effects,Generators}/VST3/<Name>.fst` from the bundle's `seedPack`, fail-closed if missing) replaces that slot/channel with EV_PLUGIN_NAME = "Fruity Wrapper", merged EV_NEW_PLUGIN (212), and EV_PLUGIN_PARAMS (213).
//      The project is written under the run's temporary directory and opened as scene (c) opens one.
//      --scene c: scene (c) only; --scene d: scene (d) only; --scene auto (the default): scene (c) over the candidates, then scene (d) when no candidate asks for the plug-in (or there is none).
//   3. instantiated: the page read the plug-in's separate wasm module with requested=1 (the line image-read: <stem>.c<base>.wasm requested=1 of the engine's stderr, xmod.ts);
//   4. processed: Space starts the play and PLAY_MS pass. True when all of these hold: quantaWhilePlaying rises in that time (audio.detail()); no engine line written in that time is a failure
//      (fle thread <n> failed, SuspendError, stopped here: they are listed in playFailures); the page's state is engine-idle after it;
//      and for generators (pluginKind === "generator", unless --allow-silent is passed for non-audio utilities such as MIDI Out / Dashboard / Fruity Dance) or whenever --require-audio is passed, nonSilentQuanta > 0 (GHS-08/PIN-05).
// stdout: one JSON line per main DLL: {"plugin":"Fruity Balance","pluginKind":"effect","audioRequired":false,"instantiated":true,"processed":false,"error":null,"elapsedMs":1234.5,"playFailures":["..."],"outputRms":0,"nonSilentQuanta":0,"quantaWhilePlaying":400,"engineStop":null,"sceneKind":"c","sceneFile":"...","candidatesTried":1}
//   engineStop (Issue #1537): null when the engine did not stop; else the stop report's facts (tools/e2e/lib/stop.mjs stopOf: exit {reason, code}, message, stop, evidence, returnAddress, registers, report)
//   and lastEngine, the last 5 "fle: " lines of the whole engine log, the ones printed before the play too (a stop during the scene is not in playFailures, which read the play's window only).
//   quantaWhilePlaying and nonSilentQuanta are the rises during the play; outputRms is audio.detail().rms after it. error is set only when the scene failed or the guest did not ask for the plug-in (a failure of the play is in playFailures).
//   sceneKind is "c" or "d" for the scene that asked for the plug-in (null when none did); sceneFile is the project of scene (c) relative to the repository (null for scene (d) and when none asked); candidatesTried is the number of scene (c)'s projects tried (0 to 5).
// stderr: the scene's steps, the play's numbers, and on a scene error, play failure (!processed), or engine stop the last engine lines. A failed run leaves its screen in .tmp-plugin-run-fail-<name>.png (the name in lower case, spaces as hyphens).
// Exit: 0 only when every target passes passes(r) (error === null, instantiated === true, processed === true, engineStop === null, sceneKind === 'c' or 'd', plus nonSilentQuanta > 0 when audioRequired is true), 1 otherwise (a name that is not an effect's or instrument's folder stops the run before anything starts), 64 for a usage error (nothing on stdout; invalid --scene, unknown --* flag, or conflicting --require-audio + --allow-silent).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Cdp, freePort, launchChrome, shutdown, sleep } from '../boot-check/cdp.mjs';
import { stageAssets } from '../boot-check/stage-assets.mjs';
import {
  EV_CURRENT_PAT,
  channelIdAt,
  encodeFlp,
  generatorPluginsOf,
  insertPluginsOf,
  parseFlp,
  parseWrapperPreset,
  patternNotesOf,
  renameGeneratorPlugin,
  renamePlugin,
  replaceGeneratorPluginWithPreset,
  replacePluginWithPreset,
  withGeneratorPatternNotes,
} from './flp.mjs';
import { stopOf } from '../e2e/lib/stop.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const appDir = path.join(repo, 'app');
const PLUGINS_DIR = path.join(repo, 'lift', 'plugins');
const PLAY_MS = 8000;
const WAIT_LIMIT_MS = 180000;
const POLL_MS = 1000;
const CDP_TIMEOUT_MS = 20000;
const SCENE_STEP_LIMIT_MS = 120000;
const MAX_CANDIDATES = 5;
const SCENES = ['c', 'd', 'auto'];

// the isolation flags of tools/boot-check/boot-bundle.mjs (the same as tools/delivery-split/measure.mjs)
const ISOLATION = [
  '--password-store=basic',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  '--no-proxy-server', '--disable-ipv6', '--disable-quic',
  '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps', '--disable-domain-reliability',
  '--no-pings', '--metrics-recording-only', '--disable-client-side-phishing-detection', '--disable-breakpad', '--disable-extensions', '--safebrowsing-disable-auto-update', '--disable-search-engine-choice-screen', '--no-service-autorun',
  '--disable-features=OptimizationHints,MediaRouter,Translate,CertificateTransparencyComponentUpdater,NetworkTimeServiceQuerying,AutofillServerCommunication,OptimizationGuideModelDownloading,SafeBrowsingEnhancedProtection,PrivacySandboxSettings4,Variations,SafeBrowsing,SafeBrowsingHashPrefixRealTimeLookups,HashPrefixRealTimeLookups,SafeBrowsingOnUIThread,SafeBrowsingNewGmsApiForBrowseUrlDatabaseCheck',
  '--variations-server-url=http://127.0.0.1:9/', '--disable-field-trial-config',
  '--force-color-profile=srgb', '--disable-lcd-text',
];

// read in the page: the state, the manifest, the marks of the timeline, and the engine's image reads
const SNAPSHOT = `(() => { const a = window.__app ?? null; return {
  state: a ? a.state : null,
  timeline: a ? a.timeline : {},
  error: a && a.error ? a.error : null,
  imageReads: a ? a.imageReads : [],
  exit: a && a.exit ? { reason: a.exit.reason, code: a.exit.code, message: String(a.exit.message ?? '') } : null,
}; })()`;

const AUDIO_DETAIL = `(() => { const a = window.__app.audio; if (!a) return null; const d = a.detail(); return { deviceState: d.deviceState, status: d.status, ctxState: d.ctxState, quantaWhilePlaying: d.quantaWhilePlaying, nonSilentQuanta: d.nonSilentQuanta, rms: d.rms }; })()`;

const SCENE_ROOM_W = 1836, SCENE_ROOM_H = 1056;
// the view before the navigation (as tools/delivery-split/measure.mjs): the Welcome window is placed when it is created
const SCENE_VIEW_START = { width: 2176, height: 1092 };
const SCENE_WIZARD = 'TWelcomeWizard';
const SCENE_MAIN_FORM = 'TFruityLoopsMainForm';
const SCENE_MISSING_PLUGINS = 'TMissingPluginsForm';
const PROBLEMS_TITLE_RE = /Problems loading/i;
const NON_PROJECT_TITLE_RE = /^(?:Problems loading|Song info\b|Welcome\b|Signature Studio\b|FL Studio(?:\s+\d+)?(?:\s*\([^)]*\))?$)/i;
const PROJECT_LOAD_TIMEOUT_MS = 60000;
const PROJECT_LOAD_POLL_MS = 500;
const PROJECT_LOAD_SETTLE_MS = 2000;
const SCENE_NO_THANKS = { dx: 512, dy: 307 };
const SCENE_LIST = { dx: 235, dy: 180 };
const SCENE_DEFAULT_ROW = { dx: 235, dy: 117 };
const SCENE_GEOMETRY = `(() => { const r = document.getElementById('desktop').getBoundingClientRect(); const g = window.__app.screen.guest; return { x: r.x, y: r.y, w: r.width, h: r.height, gw: g.width, gh: g.height }; })()`;
const SCENE_ROOM = `(() => { const s = document.getElementById('stage').getBoundingClientRect(); return { sw: s.width, sh: s.height, iw: window.innerWidth, ih: window.innerHeight }; })()`;
const SCENE_WINDOWS = `(async () => (await window.__app.deskDumpBase64(false)).windows)()`;
const OPEN_BOX_EXPR = "document.getElementById('filedlg-input') ? 'filedlg' : (document.getElementById('fx-input-files') ? 'explorer' : null)";
export const FILE_DLG_WAIT_STATE_EXPR =
  '(() => { const fd = window.__app?.fileDlg; const hist = Array.isArray(fd?.history) ? fd.history : []; const last = hist.length ? hist[hist.length - 1] : null; return { requests: fd?.requests?.length ?? 0, open: Boolean(fd?.open), lastOutcome: last?.outcome ?? null, lastId: last?.id ?? null }; })()';
const ENGINE_STATE_EXPR = 'window.__app?.state ?? null';
export const FILE_DLG_DIAG_EXPR =
  "(async () => { const a = window.__app; const raw = a && a.pageLog ? a.pageLog() : []; const trim = (l) => String(l).slice(0, 120); const matched = raw.filter((l) => /dialog|chooser|Open|Save|cancelled|refused|unavailable|storage|reason|error/i.test(l)); const priority = matched.filter((l) => /cancelled|refused|unavailable|storage|reason|error/i.test(l) && !/\\boffers:/.test(l)); const prio = priority.slice(-6); const other = matched.filter((l) => !priority.includes(l)); const rest = other.slice(-Math.max(0, 8 - prio.length)); const hist = Array.isArray(a?.fileDlg?.history) ? a.fileDlg.history.slice(-5) : null; const sg = a?.storageGate ? { ok: Boolean(a.storageGate.ok), status: a.storageGate.status ?? null, detail: a.storageGate.detail ? String(a.storageGate.detail).slice(0, 120) : null } : null; let est = null; try { const e = typeof navigator !== 'undefined' && navigator?.storage?.estimate ? await navigator.storage.estimate() : null; if (e) est = { usage: e.usage ?? null, quota: e.quota ?? null }; } catch {} return { requests: a?.fileDlg?.requests?.length ?? null, open: a?.fileDlg?.open ?? null, state: a?.state ?? null, storageGate: sg, storageEstimate: est, lines: [...prio, ...rest].map(trim), history: hist }; })()";
const FX_CRUMBS_READY_EXPR = "(() => { const c = document.getElementById('fx-crumbs'); return !!c && c.textContent.trim() !== ''; })()";
const FX_DIALOG_STATE_EXPR =
  "(() => { const open = Boolean(document.getElementById('fx-input-files')); const rows = Array.from(document.querySelectorAll('#fx-list [data-name]'), (r) => ({ name: r.getAttribute('data-name'), ariaSelected: r.getAttribute('aria-selected') })); const statusEl = document.getElementById('fx-status'); const status = (statusEl?.textContent ?? '').trim(); const statusError = statusEl?.dataset?.error === '1'; return { open, rows, status, statusError }; })()";
const FX_OK_POINT_EXPR =
  "(() => { const e = document.getElementById('fx-ok'); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()";
const FX_ROW_POINT_FN = `function(targetName) {
  const e = Array.from(document.querySelectorAll('#fx-list [data-name]')).find((el) => el.getAttribute('data-name') === targetName);
  if (!e) return null;
  const list = document.getElementById('fx-list');
  if (list && list.scrollHeight > list.clientHeight) {
    const lb = list.getBoundingClientRect();
    const rb = e.getBoundingClientRect();
    if (rb.top < lb.top) list.scrollTop -= lb.top - rb.top;
    else if (rb.bottom > lb.bottom) list.scrollTop += rb.bottom - lb.bottom;
  }
  const b = e.getBoundingClientRect();
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}`;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** the name as the lookup compares it: case, spaces and hyphens do not count */
export const keyOf = (s) => String(s).toLowerCase().replace(/[\s-]+/g, '');

const isSafeVst3Stem = (stem) =>
  stem.length > 0 &&
  stem !== '.' &&
  stem !== '..' &&
  !stem.includes('..') &&
  !/[<>:"|?*]/.test(stem) &&
  [...stem].every((c) => c.charCodeAt(0) >= 0x20);

/** extracts the safe display stem `<Name>` from an external VST3 guest path (`VST3\<Name>.vst3` under Common Files\VST3, matching plugins.rs and plugin-rows.mjs, Issue #1838); returns null otherwise */
export function externalVst3Stem(guest) {
  const raw = String(guest ?? '');
  if (raw.includes('/')) return null;
  const dirs = raw.split('\\');
  if (dirs.length !== 2 || !/^VST3$/i.test(dirs[0] ?? '') || !/\.vst3$/i.test(dirs[1])) return null;
  const stem = dirs[1].slice(0, -5);
  return isSafeVst3Stem(stem) ? stem : null;
}

/** whether a plugin.tsv guest path names an external VST3 module (`VST3\<Name>.vst3` under Common Files\VST3, Issue #1838) with a safe single-segment filename stem */
export function isExternalVst3Guest(guest) {
  return externalVst3Stem(guest) !== null;
}

/** the effect and instrument rows of lift/plugins: one per main DLL (role 本体) whose key starts with effects. or generators.; `name` is the plug-in's folder in the guest ("Fruity Balance", "Sytrus") or the .vst3 stem for external VST3 rows ("OTT", "Vital", "kHs Filter"), `stem` the DLL's key without .dll, `isExternal` true for external VST3 rows */
export function effectRows(pluginsDir = PLUGINS_DIR) {
  const rows = [];
  for (const folder of fs.readdirSync(pluginsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
    const tsv = path.join(pluginsDir, folder, 'plugin.tsv');
    if (!fs.existsSync(tsv)) continue;
    const lines = fs.readFileSync(tsv, 'utf8').split(/\r?\n/).filter((l) => l.length > 0 && !l.startsWith('#'));
    const head = lines[0].split('\t');
    for (const l of lines.slice(1)) {
      const r = Object.fromEntries(l.split('\t').map((c, i) => [head[i], c]));
      if (r.role !== '本体' || !/^(effects|generators)\./.test(r.key ?? '')) continue;
      const guest = String(r.guest ?? '');
      const dirs = guest.split('\\');
      const vst3Stem = externalVst3Stem(guest);
      const isExternal = vst3Stem !== null;
      const name = isExternal ? vst3Stem : (dirs.length >= 2 ? dirs[dirs.length - 2] : folder);
      rows.push({ folder, name, key: r.key, stem: r.key.replace(/\.dll$/i, ''), isExternal });
    }
  }
  return rows;
}

/** the effect and instrument rows of the names given (a name is a folder of lift/plugins); throws when a name is not an effect's or instrument's folder */
export function resolveNames(names, rows = effectRows()) {
  return names.flatMap((n) => {
    const hits = rows.filter((r) => keyOf(r.folder) === keyOf(n));
    if (hits.length === 0) throw new Error(`no effect plug-in named "${n}" (a folder of lift/plugins with an effects.* or generators.* main DLL)`);
    return hits;
  });
}

/** the .flp files under a folder, in path order */
function flpFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...flpFiles(p));
    else if (/\.flp$/i.test(e.name)) out.push(p);
  }
  return out;
}

/** the code unit (1 byte for ASCII, 2 bytes for UTF-16LE) at byte `at` of `buf`; null outside the buffer */
const unitAt = (buf, at, unit) => (at >= 0 && at + unit <= buf.length ? (unit === 2 ? buf.readUInt16LE(at) : buf[at]) : null);
/** an ASCII letter or digit (英数字). Other characters, a non-ASCII letter included, do not touch a name */
const isAsciiAlnum = (u) => u !== null && /^[0-9A-Za-z]$/.test(String.fromCharCode(u));
const isSpace = (u) => u !== null && /^\s$/.test(String.fromCharCode(u));

/** whether the name at byte `at` (`len` bytes, code units of `unit` bytes) is at a boundary: the unit before it is not a letter or digit, and the unit after it is not one either;
 *  a space after it is a boundary unless a letter or digit follows the space ("Fruity Delay Bank", "Fruity Delay 2" are other names) */
export function atBoundary(buf, at, len, unit = 2) {
  if (isAsciiAlnum(unitAt(buf, at - unit, unit))) return false;
  const after = unitAt(buf, at + len, unit);
  if (isSpace(after)) return !isAsciiAlnum(unitAt(buf, at + len + unit, unit));
  return !isAsciiAlnum(after);
}

/** whether the bytes name `name` at a boundary, as UTF-16LE or as ASCII (the internal name) */
function namedIn(buf, name) {
  return [[Buffer.from(name, 'utf16le'), 2], [Buffer.from(name, 'latin1'), 1]].some(([needle, unit]) => {
    for (let at = buf.indexOf(needle); at >= 0; at = buf.indexOf(needle, at + 1)) if (atBoundary(buf, at, needle.length, unit)) return true;
    return false;
  });
}

/** the candidate projects of scene (c) (Issue #1524): the .flp files whose text holds the name at a boundary, as UTF-16LE or as ASCII (the internal name), in root order, then the ones that name fewer
 *  other effect plug-ins first (Issue #1537: a project with many plug-ins stops in one of them, not in the one asked for; the default counts the effects.* rows only, so an instrument's name does not change the order, Issue #1553), then the smaller first (path order on a tie);
 *  a file that another root gives under the same relative path is listed once (the first root's); at most `max` */
export function candidatesFor(name, roots, max = Infinity, pluginNames = effectRows().filter((r) => !r.isExternal && r.key.startsWith('effects.')).map((r) => r.name)) {
  const out = [];
  const seen = new Set();
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const hits = flpFiles(root).flatMap((f) => {
      const buf = fs.readFileSync(f);
      if (!namedIn(buf, name)) return [];
      const others = pluginNames.filter((n) => keyOf(n) !== keyOf(name) && namedIn(buf, n)).length;
      return [{ f, size: buf.length, others }];
    }).filter((h) => !seen.has(path.relative(root, h.f)));
    for (const h of hits) seen.add(path.relative(root, h.f));
    out.push(...hits.sort((a, b) => a.others - b.others || a.size - b.size).map((h) => h.f));
  }
  return out.slice(0, max);
}

/** the project that names the plug-in (scene (c)): the first candidate of candidatesFor; null when none does */
export function projectFor(name, roots) {
  return candidatesFor(name, roots, 1)[0] ?? null;
}

/** .flp files under a relative subfolder of the roots, in root order, then path order */
function flpsUnder(roots, ...segments) {
  return roots.flatMap((root) => {
    const dir = path.join(root, ...segments);
    return fs.existsSync(dir) ? flpFiles(dir) : [];
  });
}

/** the template projects (Data/Templates under the roots): the .flp files, in root order, then path order */
function templatesFor(roots) {
  return flpsUnder(roots, 'Data', 'Templates');
}

/** the demo projects (Data/Demo projects under the roots): the .flp files, in root order, then path order */
function demoProjectsFor(roots) {
  return flpsUnder(roots, 'Data', 'Demo projects');
}

function safeJoinUnder(baseDir, relPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolved = path.resolve(resolvedBase, relPath);
  if (!resolved.startsWith(`${resolvedBase}${path.sep}`)) {
    throw new Error(`unsafe path outside ${resolvedBase}: ${relPath}`);
  }
  return resolved;
}

function seedHostPathForGuest(tsvText, guestSuffixLower) {
  for (const line of String(tsvText).split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const f = line.split('\t');
    if (f.length < 3) continue;
    const [guest, host] = f;
    if (host === '-') continue;
    if (!guest.replace(/\//g, '\\').toLowerCase().endsWith(guestSuffixLower)) continue;
    if (!host || host.startsWith('@lazy-file:') || host.startsWith('/') || host.split(/[\\/]/).includes('..')) {
      throw new Error(`unsafe seed host path for ${guest}: ${host}`);
    }
    return host;
  }
  return null;
}

function readSeedPackEntry(packBuf, entryPath) {
  if (packBuf.length < 12 || packBuf.subarray(0, 8).toString('ascii') !== 'SSSEEDP1') {
    throw new Error('not an SSSEEDP1 seed pack');
  }
  const headerLen = packBuf.readUInt32LE(8);
  const dataStart = 12 + headerLen;
  if (dataStart > packBuf.length) throw new Error('truncated SSSEEDP1 header');
  const header = JSON.parse(packBuf.subarray(12, dataStart).toString('utf8'));
  if (!Array.isArray(header.files)) throw new Error('invalid SSSEEDP1 header: missing files');
  const hit = header.files.find((f) => f.path === entryPath);
  if (!hit) return null;
  const start = dataStart + hit.offset;
  const end = start + hit.size;
  if (start < dataStart || end > packBuf.length) throw new Error(`truncated SSSEEDP1 entry: ${entryPath}`);
  return packBuf.subarray(start, end);
}

/** reads an external VST3 Fruity Wrapper preset (`Installed/{Effects,Generators}/VST3/<Name>.fst`) from the bundle's authoritative `seedPack` (`manifest.json` -> `br/<bundle>/seed.*.sspack` -> `seed/vfs-seed-idle1.tsv` -> `seed/<host>`), failing closed if missing or malformed */
export function readExternalPresetFromBundle(name, { kind = 'effect', bundleDir, brDir = null } = {}) {
  const category = kind === 'generator' ? 'Generators' : 'Effects';
  const relPreset = `Installed/${category}/VST3/${name}.fst`;
  const guestSuffixLower = `\\plugin database\\installed\\${category.toLowerCase()}\\vst3\\${name.toLowerCase()}.fst`;
  if (!bundleDir) {
    throw new Error(`missing bundleDir for external VST3 Fruity Wrapper preset ${relPreset}`);
  }
  const manifestPath = path.join(bundleDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`missing bundle manifest ${manifestPath} while loading external VST3 preset ${relPreset}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const seedUrl = manifest?.seedPack?.url;
  if (typeof seedUrl !== 'string' || seedUrl.length === 0) {
    throw new Error(`bundle manifest ${manifestPath} has no seedPack.url while loading external VST3 preset ${relPreset}`);
  }
  const seedBase = decodeURIComponent(path.posix.basename(seedUrl.split(/[?#]/)[0]));
  const resolvedBrDir = brDir ?? path.resolve(bundleDir, '..', '..', 'br', path.basename(bundleDir));
  const seedPackPath = safeJoinUnder(resolvedBrDir, seedBase);
  if (!fs.existsSync(seedPackPath)) {
    throw new Error(`missing bundle seedPack ${seedPackPath} while loading external VST3 preset ${relPreset}`);
  }
  const raw = fs.readFileSync(seedPackPath);
  const packBuf = manifest.seedPack.compression === 'br' ? zlib.brotliDecompressSync(raw) : raw;
  const tsvBuf = readSeedPackEntry(packBuf, 'seed/vfs-seed-idle1.tsv');
  if (!tsvBuf) {
    throw new Error(`seedPack ${seedPackPath} has no seed/vfs-seed-idle1.tsv while loading external VST3 preset ${relPreset}`);
  }
  const hostRel = seedHostPathForGuest(tsvBuf.toString('utf8'), guestSuffixLower);
  if (!hostRel) {
    throw new Error(
      `missing external VST3 Fruity Wrapper preset ${relPreset} in ${seedPackPath}#seed/vfs-seed-idle1.tsv (required for scene (d) of external VST3 ${kind} "${name}")`,
    );
  }
  const entryPath = `seed/${hostRel.replace(/\\/g, '/')}`;
  const fstBuf = readSeedPackEntry(packBuf, entryPath);
  if (!fstBuf) {
    throw new Error(`seedPack ${seedPackPath} maps ${relPreset} to ${entryPath}, but that entry is missing`);
  }
  return { source: `${seedPackPath}#${entryPath}`, bytes: Buffer.from(fstBuf) };
}

/** the project of scene (d) (Issue #1524):
 *  - kind 'effect' (default): first template under Data/Templates with 1 mixer insert plug-in (else first with >=1), renamed via renamePlugin (or replaced via replacePluginWithPreset when isExternal is true).
 *  - kind 'generator': searches Data/Templates first, then Data/Demo projects fallback for an .flp with a channel rack generator plug-in (preferring fewest generators, then smallest size), renamed via renameGeneratorPlugin (or replaced via replaceGeneratorPluginWithPreset when isExternal is true), then given an isolated Pattern Mode pattern (EV_LOOP_ACTIVE=0, EV_CURRENT_PAT, EV_NEW_PAT, EV_NOTE_DATA 224) targeting ONLY the replaced generator's EV_NEW_CHAN ID so synthesizers receive real MIDI notes during playback without triggering other channels.
 *  - For external VST3 plug-ins (`isExternal: true`), loads and validates the Fruity Wrapper preset (`Installed/{Effects,Generators}/VST3/<Name>.fst`) strictly from the bundle's `seedPack`, failing closed with a clear error if missing or invalid.
 *  Written into `dir`; null when no matching template/demo project is found. */
export function sceneProjectFor(name, roots, dir, { kind = 'effect', isExternal = false, bundleDir = null, brDir = null } = {}) {
  const isGenerator = kind === 'generator';
  let preset = null;
  let presetSource = null;
  if (isExternal) {
    const found = readExternalPresetFromBundle(name, { kind, bundleDir, brDir });
    presetSource = found.source;
    try {
      preset = parseWrapperPreset(found.bytes);
    } catch (e) {
      throw new Error(`${presetSource}: ${e.message}`);
    }
  }
  const pools = isGenerator ? [templatesFor(roots), demoProjectsFor(roots)] : [templatesFor(roots)];
  let pick = null;
  for (const files of pools) {
    const matches = [];
    for (const f of files) {
      let buf;
      let parsed;
      try {
        buf = fs.readFileSync(f);
        parsed = parseFlp(buf);
      } catch {
        continue;
      }
      const n = isGenerator ? generatorPluginsOf(parsed.events).length : insertPluginsOf(parsed.events).length;
      if (n > 0) matches.push({ file: f, parsed, n, size: buf.length });
    }
    if (matches.length > 0) {
      pick = isGenerator
        ? matches.sort((a, b) => a.n - b.n || a.size - b.size)[0]
        : (matches.find((t) => t.n === 1) ?? matches[0]);
      break;
    }
  }
  if (!pick) return null;
  const project = safeJoinUnder(dir, `${name.toLowerCase().replace(/\s+/g, '-')}.flp`);
  let rewritten = isExternal
    ? (isGenerator ? replaceGeneratorPluginWithPreset(pick.parsed, preset) : replacePluginWithPreset(pick.parsed, preset))
    : (isGenerator ? renameGeneratorPlugin(pick.parsed, name) : renamePlugin(pick.parsed, name));
  let notes = null;
  if (isGenerator) {
    const targetAt = generatorPluginsOf(pick.parsed.events)[0];
    const channelId = channelIdAt(pick.parsed.events, targetAt);
    if (channelId === null) {
      throw new Error(`${pick.file}: replaced channel rack generator at event #${targetAt} has no owning EV_NEW_CHAN (64)`);
    }
    rewritten = withGeneratorPatternNotes(rewritten, channelId);
    const curPatEv = rewritten.events.find((e) => e.id === EV_CURRENT_PAT && e.data.length >= 2);
    const pattern = curPatEv ? curPatEv.data.readUInt16LE(0) : 1;
    const noteCount = patternNotesOf(rewritten.events).filter((n) => n.pattern === pattern && n.channel === channelId).length;
    if (noteCount === 0) {
      throw new Error(`${pick.file}: failed to attach pattern notes for generator channel ${channelId}`);
    }
    notes = { channelId, pattern, noteCount };
  }
  fs.writeFileSync(project, encodeFlp(rewritten));
  return isExternal
    ? { template: pick.file, project, kind, isExternal: true, presetSource, ...(notes ? { notes } : {}) }
    : { template: pick.file, project, kind, ...(notes ? { notes } : {}) };
}

/** the reads of the plug-in's separate wasm module (its image-read line is named <stem>.c<base>.wasm, xmod.ts) */
export function wasmReadRe(stem) {
  return new RegExp(`^${escapeRe(stem)}(\\.[^.\\s]+)?\\.wasm$`);
}

/** an engine line that is a failure of the play: a thread that failed, a suspend error, or the engine's stop (Issue #1371) */
export const isPlayFailure = (line) => /fle thread \d+ failed|SuspendError|stopped here/.test(line);

/** whether a main DLL target or key (`effects.*` or `generators.*`) is a generator/instrument or an effect */
export const pluginKindOf = (t) =>
  typeof t === 'string'
    ? (t.startsWith('generators.') ? 'generator' : 'effect')
    : (t.key.startsWith('generators.') ? 'generator' : 'effect');

/** non-audio generator utilities/controllers that emit no audio by design and are permitted to opt out via --allow-silent (GHS-08/PIN-05: excludes real instruments and audio/plugin hosts such as Fruity Wrapper, Patcher, ReWired) */
export const SILENT_UTILITY_GENERATORS = new Set([
  'dashboard',
  'fruitydance',
  'fruityenvelopecontroller',
  'fruitykeyboardcontroller',
  'fruityvideoplayer',
  'fruityvoltagecontroller',
  'midiout',
]);

/** whether `name` is an allowlisted non-audio utility generator permitted to opt out of audio output via `--allow-silent` */
export const isSilentUtilityPlugin = (name) => SILENT_UTILITY_GENERATORS.has(keyOf(name ?? ''));

const NON_SILENT_FAILURE_PREFIX = 'nonSilentQuanta did not rise';

/** whether non-silent audio output (`nonSilentQuanta > 0`) is required for row `r`: true for generators by default (GHS-08/PIN-05) or when `requireAudio` / `r.audioRequired` is set; `allowSilent` opts out ONLY for allowlisted non-audio utility generators (`SILENT_UTILITY_GENERATORS`) */
export const requiresAudioFor = (r, { requireAudio, allowSilent } = {}) => {
  if (requireAudio === true) return true;
  if (allowSilent === true) {
    if (r?.pluginKind !== 'generator' && r?.audioRequired !== true) return false;
    if (isSilentUtilityPlugin(r?.plugin)) return false;
    return true;
  }
  if (typeof r?.audioRequired === 'boolean') return r.audioRequired;
  return r?.pluginKind === 'generator';
};

/** whether an instantiated row failed STRICTLY due to silent audio (zero scene error, zero engineStop, and playFailures contains ONLY the nonSilentQuanta failure) */
export const isSilenceOnlyFailure = (r) =>
  r !== null && typeof r === 'object' &&
  r.instantiated === true &&
  r.error === null &&
  r.engineStop === null &&
  Array.isArray(r.playFailures) &&
  r.playFailures.length > 0 &&
  r.playFailures.every((f) => String(f).startsWith(NON_SILENT_FAILURE_PREFIX));

/** the failures of one play: the engine's lines of the window that are failures, the state after the play unless engine-idle, no rise of quantaWhilePlaying, and no nonSilentQuanta rise when requireAudio is true */
export function playFailuresOf({ lines, state, stateNote = '', quanta, nonSilentQuanta, requireAudio = false, note = '' }) {
  const out = lines.filter(isPlayFailure).map((l) => l.slice(0, 300));
  if (state !== 'engine-idle') out.push(`state ${state} after the play${stateNote}`);
  if (!(quanta > 0)) out.push(`quantaWhilePlaying did not rise in ${PLAY_MS / 1000} s${note}`);
  if (requireAudio && !(typeof nonSilentQuanta === 'number' && Number.isFinite(nonSilentQuanta) && nonSilentQuanta > 0)) {
    out.push(`${NON_SILENT_FAILURE_PREFIX} in ${PLAY_MS / 1000} s (nonSilentQuanta=${nonSilentQuanta ?? 'null'})${note}`);
  }
  return out;
}

/** a result line passes (Issue #1524; GHS-08/PIN-05): the guest asked for the plug-in in scene (c) or (d), the plug-in was instantiated and processed, error is null, engineStop is null, and when non-silent audio is required (generators by default unless allowSilent, or requireAudio=true) nonSilentQuanta > 0 */
export const passes = (r, opts = {}) =>
  r !== null && typeof r === 'object' &&
  r.error === null &&
  r.instantiated === true &&
  r.processed === true &&
  r.engineStop === null &&
  (r.sceneKind === 'c' || r.sceneKind === 'd') &&
  (!requiresAudioFor(r, opts) || (typeof r.nonSilentQuanta === 'number' && Number.isFinite(r.nonSilentQuanta) && r.nonSilentQuanta > 0));

/** the windows of a window list: the lid at (x, y) and the class of each line (the page's format: lid N at (x, y) WxH ... class "..." title "...") */
function parseWindows(text) {
  return text.split('\n').map((l) => /^lid (\d+) at \((-?\d+), (-?\d+)\) (\d+)x(\d+)(.*)$/.exec(l)).filter(Boolean).map((m) => {
    const names = /class "([^"]*)"/.exec(m[6]);
    const title = /title "([^"]*)"/.exec(m[6]);
    return { lid: Number(m[1]), x: Number(m[2]), y: Number(m[3]), w: Number(m[4]), h: Number(m[5]), cls: names ? names[1] : '', title: title ? title[1] : '' };
  });
}

/** the engine's stop of a run (Issue #1537): null when the page recorded no exit of the engine (a "== stop: returned from entry" line is a normal return, not a stop); else the stop report's facts (tools/e2e/lib/stop.mjs stopOf: exit, message, stop, registers, report)
 *  and the last 5 "fle: " lines of the WHOLE log, the ones printed before the play too (a stop during the scene is not in the play's window) */
export function engineStopOf(lines, exit) {
  const strip = (l) => l.replace(/^\[err\] ?/, '').replace(/^sigengine: /, '');
  if (exit === null) return null;
  const lastEngine = lines.map(strip).filter((l) => l.startsWith('fle: ')).slice(-5).map((l) => l.slice(0, 400));
  return { ...stopOf(lines, exit), lastEngine };
}

const ROUTINE_ENGINE_PROBE_RE = /^\[err\]\s+(?:missing-path:|missing-proc:|enum-dir:|webview2:|env:|window table:\s+\d+ entries\b|handle 0x[0-9a-f]+\s+lid \d+\s+class "|surface of top-level window lid \d+:|first non-background pixel on a drawing surface\b|first drawing call discarded because its window is not visible \(decision 0126, S-draw-hidden\):|input:\s+WM_DISPLAYCHANGE\s+\d+x\d+\s+dpi\s+\d+\s+to\s+\d+\s+top-level windows\b|fle:\s+display-change:\s+thread\s+\d+\s+holds\s+0\s+libc mutex\(es\);|fle:\s+webview2 area:\s+\d+\s+pixels given the desk colour (?:when the surface of lid \d+ was made|after a write to lid \d+) \(Issue #1483\)|filedlg:\s+THE\s+(?:SELECTION|SAVE TARGET)\s+WAS\s+(?:GIVEN BY THE HARNESS|MADE BY THE PERSON)\b|fle:\s+act1-net\b.*(?:->\s*(?:handle\s+0x[0-9a-f]+|HTTP\s+2\d\d\b)|\tInternetOpenUrlW\t[^\n]*\theaders=(?:given|NULL)\tflags=(?:0x[0-9a-f]+|0)\b))/i;
const PIXEL_EVIDENCE_RE = /^(?:(?:sigengine:\s*)?runtime message:\s*)?first non-background pixel\b/i;
const STOP_REPORT_HEADER_RE = /^(?:sigengine:\s*)?(?:== stop:(?!\s*returned from entry\b)|runtime message:(?!\s*first non-background pixel\b)|abort kind:|guest stack at rsp\b)/i;

/** Formats a compact stderr stop summary from engineStopOf() (where stop is an EngineStop object { lastEngine, stopLine, abortKind, memoryBytes } or null), placing plugin, exit, stop, returnAddress, and stopLastEngine ahead of message/evidence/lastEngine and filtering decision-0126 pixel telemetry so judge.txt/.handoff.md preserve the real crashing DLL address within the 300-char line clip. */
export function formatEngineStopStderr(pluginName, engineStop) {
  if (!engineStop || typeof engineStop !== 'object') return '';
  const parts = [];
  if (pluginName) parts.push(`plugin ${JSON.stringify(String(pluginName))}`);
  parts.push(`exit ${JSON.stringify(engineStop.exit)}`);
  const stopObj = engineStop.stop && typeof engineStop.stop === 'object' ? engineStop.stop : null;
  const stopLine = stopObj?.stopLine ? String(stopObj.stopLine).slice(0, 120) : '';
  const abortKind = stopObj?.abortKind ? String(stopObj.abortKind).slice(0, 60) : '';
  const stopLabel = stopLine && abortKind && !stopLine.includes(abortKind)
    ? `${stopLine} (${abortKind})`.slice(0, 140)
    : (stopLine || abortKind);
  if (stopLabel) parts.push(`stop ${JSON.stringify(stopLabel)}`);
  if (engineStop.returnAddress) parts.push(`returnAddress ${JSON.stringify(String(engineStop.returnAddress))}`);
  const stopLastEngine = stopObj?.lastEngine ? String(stopObj.lastEngine).slice(0, 160) : '';
  if (stopLastEngine) parts.push(`stopLastEngine ${JSON.stringify(stopLastEngine)}`);
  const rawMsg = engineStop.message ? String(engineStop.message) : '';
  const msg = PIXEL_EVIDENCE_RE.test(rawMsg)
    ? (rawMsg.match(/\[import\s+[^\]]+\]/)?.[0] ?? '')
    : rawMsg.slice(0, 160);
  if (msg && msg !== stopLastEngine && msg !== stopLabel) parts.push(`message ${JSON.stringify(msg)}`);
  const rawEv = engineStop.evidence ? String(engineStop.evidence) : '';
  const evText = PIXEL_EVIDENCE_RE.test(rawEv) ? '' : rawEv.slice(0, 160);
  if (evText && evText !== msg && evText !== stopLastEngine) parts.push(`evidence ${JSON.stringify(evText)}`);
  parts.push(`lastEngine ${JSON.stringify(engineStop.lastEngine)}`);
  const lines = [`engine stop: ${parts.join(', ')}`];
  if (Array.isArray(engineStop.report)) {
    const headers = engineStop.report
      .map((l) => String(l ?? '').trim())
      .filter((l) => STOP_REPORT_HEADER_RE.test(l))
      .slice(0, 6)
      .map((l) => l.slice(0, 240));
    for (const h of headers) lines.push(h);
  }
  return `${lines.join('\n')}\n`;
}

/** Selects up to `limit` tail engine log lines on failure, filtering memory-usage and routine Win32/WebView2 probes (falling back to non-memory lines only if everything was filtered). */
export function selectFailEngineLogLines(rawLines, limit = 40) {
  if (!Array.isArray(rawLines) || rawLines.length === 0) return [];
  const nonMem = rawLines.map((l) => String(l ?? '')).filter((l) => !/memory-usage/.test(l));
  if (nonMem.length === 0) return [];
  const filtered = nonMem.filter((l) => !ROUTINE_ENGINE_PROBE_RE.test(l.trimStart()));
  return (filtered.length > 0 ? filtered : nonMem).slice(-limit);
}

/** a result line with nothing measured (the fields of the JSON line, in their order) */
const blankRow = (plugin, error, pluginKind = null, audioRequired = null) => ({ plugin, pluginKind, audioRequired, instantiated: false, processed: false, error, elapsedMs: null, playFailures: [], outputRms: null, nonSilentQuanta: null, quantaWhilePlaying: null, engineStop: null });

const timed = (p, ms, what) => {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`timeout ${ms} ms: ${what}`)), ms); })]).finally(() => clearTimeout(t));
};

/** Hardened Ctrl+O -> file-open flow (aligned with tools/e2e/lib/flow.mjs openProjectFile):
 *  multi-attempt Ctrl+O retry for both focus-slip (no new fileDlg request) and cancelled/refused settled dialogs
 *  (new request settled with open=false), #fx-crumbs waitListing, #fx-list-only scroll via static CDP
 *  Runtime.callFunctionOn (zero dynamic eval interpolation), aria-selected="true" gate before #fx-ok, and close + late-settle verification. */
export async function openProjectInDialog(
  { S, ev, projectPath, ctrlO, dismissProblems, steps = [] },
  {
    openRetries = 4,
    openRetryDelayMs = 5000,
    cancelledRetryDelayMs = 500,
    openTimeoutMs = 40000,
    openPollMs = 500,
    listingTimeoutMs = 20000,
    listingPollMs = 200,
    listingSettleMs = 300,
    uploadTimeoutMs = 30000,
    uploadPollMs = 500,
    confirmRetries = 3,
    closeWaitMs = 3000,
    settleTimeoutMs = 15000,
    pollMs = 150,
    clickDelayMs = 60,
    clickAfterMs = 150,
  } = {},
) {
  if (!fs.existsSync(projectPath)) throw new Error(`no project file ${projectPath}`);
  await S('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {});
  const readWaitState = async () => {
    const ws = await ev(FILE_DLG_WAIT_STATE_EXPR).catch(() => null);
    if (!ws || typeof ws !== 'object') return { requests: 0, open: false, lastOutcome: null, lastId: null };
    return {
      requests: Number(ws.requests) || 0,
      open: Boolean(ws.open),
      lastOutcome: ws.lastOutcome ?? null,
      lastId: ws.lastId ?? null,
    };
  };
  const initWs = await readWaitState();
  let reqBefore = initWs.requests;
  let lastIdBefore = initWs.lastId;
  await ctrlO();
  steps.push('Ctrl+O');
  const maxOpenRetries = Math.max(0, Number(openRetries) || 0);
  const windowPollMs = Math.max(1, Number(openPollMs) || 500);
  const cancelDelayMs = Math.max(0, Number(cancelledRetryDelayMs) || 0);
  let box = null;
  let openAttempts = 0;
  let lastOpenAt = Date.now();
  const t0 = Date.now();
  while (!box && Date.now() - t0 < openTimeoutMs) {
    box = await ev(OPEN_BOX_EXPR);
    if (box) break;
    if (openAttempts < maxOpenRetries) {
      const elapsedSinceOpen = Date.now() - lastOpenAt;
      if (elapsedSinceOpen >= cancelDelayMs) {
        const ws = await readWaitState();
        const settledCancelled =
          ws.requests > reqBefore &&
          ws.lastId !== null &&
          ws.lastId !== lastIdBefore &&
          ws.open === false &&
          (ws.lastOutcome === 'cancelled' || ws.lastOutcome === 'refused');
        const focusSlip = ws.requests === reqBefore && elapsedSinceOpen >= openRetryDelayMs;
        if (settledCancelled || focusSlip) {
          const st = await ev(ENGINE_STATE_EXPR).catch(() => null);
          if (st === 'error' || st === 'exited') break;
          const d = await dismissProblems();
          if (d > 0 || st === 'engine-idle') {
            lastOpenAt = Date.now();
            reqBefore = ws.requests;
            lastIdBefore = ws.lastId;
            openAttempts++;
            if (settledCancelled) {
              const idTag = ws.lastId !== null ? ` #${ws.lastId}` : '';
              steps.push(`dialog${idTag} settled as ${ws.lastOutcome}, Ctrl+O retry ${openAttempts}`);
            } else {
              steps.push(d > 0 ? `the Problems box closed, Ctrl+O retry ${openAttempts}` : `Ctrl+O retry ${openAttempts} (focus-slip)`);
            }
            await ctrlO();
            continue;
          }
          if (focusSlip) lastOpenAt = Date.now();
        }
      }
    }
    await sleep(windowPollMs);
  }
  if (!box) {
    const diag = await ev(FILE_DLG_DIAG_EXPR).catch((e) => String(e?.message ?? e));
    throw new Error(`no open box (#filedlg-input or #fx-input-files) ${Math.round(openTimeoutMs / 1000)} s after Ctrl+O: ${JSON.stringify(diag)}`);
  }
  const fileName = path.basename(projectPath);
  const setFile = async (selector) => {
    const doc = await S('DOM.getDocument', {});
    const q = await S('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
    if (!q.nodeId) throw new Error(`${selector} is not a node`);
    await S('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [projectPath] });
  };
  if (box === 'filedlg') {
    await setFile('#filedlg-input');
    steps.push(`${fileName} given to #filedlg-input`);
    return 'filedlg';
  }
  const clickPoint = async (pt) => {
    await S('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none', buttons: 0, pointerType: 'mouse' });
    if (clickDelayMs > 0) await sleep(clickDelayMs);
    await S('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse' });
    if (clickDelayMs > 0) await sleep(clickDelayMs);
    await S('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' });
    if (clickAfterMs > 0) await sleep(clickAfterMs);
  };
  const readDialogState = async () => {
    const snap = await ev(FX_DIALOG_STATE_EXPR);
    if (!snap) return null;
    const row = Array.isArray(snap.rows) ? snap.rows.find((r) => r.name === fileName) : null;
    return {
      open: Boolean(snap.open),
      rowPresent: Boolean(row),
      ariaSelected: row ? row.ariaSelected : null,
      status: snap.status ?? '',
      statusError: Boolean(snap.statusError),
    };
  };
  const rowPoint = async () => {
    const docObj = await S('Runtime.evaluate', { expression: 'document', returnByValue: false });
    const objectId = docObj?.result?.objectId;
    if (!objectId) return null;
    try {
      const r = await S('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: FX_ROW_POINT_FN,
        arguments: [{ value: fileName }],
        returnByValue: true,
      });
      if (r?.exceptionDetails) throw new Error(`evaluate: ${r.exceptionDetails.text}`);
      return r?.result?.value ?? null;
    } finally {
      await S('Runtime.releaseObject', { objectId }).catch(() => {});
    }
  };
  // Wait for initial folder listing (#fx-crumbs populated) before uploading/selecting
  const listStart = Date.now();
  while (Date.now() - listStart < listingTimeoutMs) {
    if (await ev(FX_CRUMBS_READY_EXPR)) {
      if (listingSettleMs > 0) await sleep(listingSettleMs);
      break;
    }
    await sleep(Math.max(1, Number(listingPollMs) || 200));
  }
  const beforeUpload = await readDialogState();
  if (!beforeUpload?.rowPresent) {
    await setFile('#fx-input-files');
    const t2 = Date.now();
    for (;;) {
      const st = await readDialogState();
      if (st?.rowPresent) break;
      if (Date.now() - t2 >= uploadTimeoutMs) {
        throw new Error(`${fileName} is not listed in the file manager ${Math.round(uploadTimeoutMs / 1000)} s after the upload`);
      }
      await sleep(Math.max(1, Number(uploadPollMs) || 500));
    }
  }
  const attempts = Math.max(1, Number(confirmRetries) || 1);
  const statePollMs = Math.max(1, Number(pollMs) || 150);
  let closed = false;
  let usedAttempt = 0;
  let okPressedCount = 0;
  let lastState = null;
  let okBaseline = null;
  const hasFreshError = (st) => Boolean(st?.statusError) && (!okBaseline?.statusError || st.status !== okBaseline.status);
  const waitForRow = async () => {
    let st = await readDialogState();
    lastState = st;
    if (st && st.open === false) return { closed: true, state: st };
    if (st?.rowPresent) return { closed: false, state: st };
    const deadline = Date.now() + closeWaitMs;
    while (Date.now() < deadline) {
      await sleep(statePollMs);
      st = await readDialogState();
      lastState = st;
      if (st && st.open === false) return { closed: true, state: st };
      if (st?.rowPresent) break;
    }
    return { closed: false, state: st };
  };
  for (let attempt = 0; attempt < attempts; attempt++) {
    const pre = await waitForRow();
    if (pre.closed) {
      closed = true;
      break;
    }
    if (!pre.state?.rowPresent) continue;
    let beforeOk = pre.state;
    if (pre.state.ariaSelected !== 'true') {
      const pt = await rowPoint();
      if (!pt) {
        const afterMissing = await readDialogState();
        lastState = afterMissing;
        if (afterMissing && afterMissing.open === false) {
          closed = true;
          break;
        }
        continue;
      }
      await clickPoint(pt);
      beforeOk = await readDialogState();
      lastState = beforeOk;
      if (beforeOk && beforeOk.open === false) {
        closed = true;
        break;
      }
      if (beforeOk?.ariaSelected !== 'true') {
        if (attempt + 1 < attempts) await sleep(statePollMs);
        continue;
      }
    }
    if (beforeOk?.ariaSelected === 'true' && !okBaseline) {
      okBaseline = { status: beforeOk.status, statusError: Boolean(beforeOk.statusError) };
    }
    const okPt = await ev(FX_OK_POINT_EXPR);
    if (!okPt) {
      const afterMissingOk = await readDialogState();
      lastState = afterMissingOk;
      if (afterMissingOk && afterMissingOk.open === false) {
        closed = true;
        break;
      }
      if (attempt + 1 < attempts) await sleep(statePollMs);
      continue;
    }
    await clickPoint(okPt);
    okPressedCount++;
    usedAttempt = attempt;
    const deadline = Date.now() + closeWaitMs;
    for (;;) {
      lastState = await readDialogState();
      if (lastState && lastState.open === false) {
        closed = true;
        break;
      }
      if (hasFreshError(lastState)) break;
      if (Date.now() >= deadline) break;
      await sleep(statePollMs);
    }
    if (closed || hasFreshError(lastState)) break;
  }
  let settledLate = false;
  if (!closed && okPressedCount > 0 && lastState?.ariaSelected === 'true' && !hasFreshError(lastState)) {
    const settleDeadline = Date.now() + Math.max(0, Number(settleTimeoutMs) || 0);
    while (Date.now() < settleDeadline) {
      await sleep(statePollMs);
      lastState = await readDialogState();
      if (lastState && lastState.open === false) {
        closed = true;
        settledLate = true;
        break;
      }
      if (hasFreshError(lastState)) break;
    }
  }
  const stillSettlingValidOpen = !closed && okPressedCount > 0 && lastState?.ariaSelected === 'true' && !hasFreshError(lastState);
  if (!closed && !stillSettlingValidOpen) {
    throw new Error(
      `file manager window did not close after ${attempts} attempts (${okPressedCount} Open presses) for ${fileName}: ${JSON.stringify({
        ariaSelected: lastState?.ariaSelected ?? null,
        rowPresent: lastState?.rowPresent ?? null,
        status: lastState?.status ?? '',
        statusError: Boolean(lastState?.statusError),
      })}`,
    );
  }
  const notes = [];
  if (openAttempts > 0) notes.push(`Ctrl+O retry ${openAttempts}`);
  if (usedAttempt > 0) notes.push(`Open attempt ${usedAttempt + 1}`);
  if (settledLate) notes.push('settled after answer');
  if (stillSettlingValidOpen) notes.push('dialog still settling');
  steps.push(`${fileName} uploaded into the file manager, chosen and Open pressed${notes.length > 0 ? ` (${notes.join(', ')})` : ''}`);
  return 'explorer';
}

/** whether a window entry is the modal "Problems loading the project" dialog (TMissingPluginsForm) */
export const isProblemsWindow = (w) =>
  Boolean(w && (w.cls === SCENE_MISSING_PLUGINS || PROBLEMS_TITLE_RE.test(String(w.title ?? ''))));

/** whether the main window (or page fallback) title shows the opened project has finished loading */
export function isProjectTitleLoaded({ projectPath, mainTitle = '', pageTitle = '', titleBefore = '' }) {
  const fileName = projectPath ? path.basename(String(projectPath)).toLowerCase() : '';
  const main = String(mainTitle ?? '').trim();
  const page = String(pageTitle ?? '').trim();
  const prev = String(titleBefore ?? '').trim();
  if (PROBLEMS_TITLE_RE.test(main) || PROBLEMS_TITLE_RE.test(page)) return false;
  if (main) {
    if (NON_PROJECT_TITLE_RE.test(main)) return false;
    if (fileName && main.toLowerCase().includes(fileName)) return true;
    return prev !== '' && main !== prev;
  }
  if (!page || NON_PROJECT_TITLE_RE.test(page)) return false;
  return Boolean(fileName) && page.toLowerCase().includes(fileName);
}

/**
 * Waits after target plug-in WASM detection for the opened `.flp` project to finish loading before playback:
 * keeps dismissing modal "Problems loading the project" dialogs (TMissingPluginsForm) until the engine settles
 * in `engine-idle` with no Problems dialog open and the opened project title visible for `settleMs`.
 * Returns immediately on engine stop (`error`/`exited`) and stays bounded by `timeoutMs`.
 */
export async function waitForProjectLoad(
  { projectPath, titleBefore = '', readSnapshot, readWindows, readTitle, dismissProblems, steps = [] },
  { timeoutMs = PROJECT_LOAD_TIMEOUT_MS, pollMs = PROJECT_LOAD_POLL_MS, settleMs = PROJECT_LOAD_SETTLE_MS } = {},
) {
  const t0 = Date.now();
  const stepPollMs = Math.max(1, Number(pollMs) || PROJECT_LOAD_POLL_MS);
  const quietTargetMs = Math.max(0, Number(settleMs) || 0);
  const limitMs = Math.max(0, Number(timeoutMs) || 0);
  let dismissed = 0;
  let quietSince = null;
  let lastSnap = null;
  let lastMainTitle = '';
  let lastPageTitle = '';
  let status = 'timeout';

  for (;;) {
    const snap = await readSnapshot().catch(() => null);
    lastSnap = snap;
    if (snap && (snap.state === 'error' || snap.state === 'exited')) {
      status = 'stopped';
      break;
    }
    const wins = await readWindows().catch(() => []);
    const pageTitle = String((await readTitle().catch(() => '')) ?? '');
    const mainTitle = Array.isArray(wins) ? (wins.find((w) => w.cls === SCENE_MAIN_FORM)?.title ?? '') : '';
    lastMainTitle = mainTitle;
    lastPageTitle = pageTitle;
    const problemsOpen = (Array.isArray(wins) && wins.some(isProblemsWindow)) || PROBLEMS_TITLE_RE.test(pageTitle);
    if (problemsOpen) {
      quietSince = null;
      dismissed += await dismissProblems().catch(() => 0);
      if (Date.now() - t0 >= limitMs) break;
      await sleep(stepPollMs);
      continue;
    }
    const titleLoaded = isProjectTitleLoaded({ projectPath, mainTitle, pageTitle, titleBefore });
    if (snap?.state === 'engine-idle' && titleLoaded) {
      if (quietSince === null) quietSince = Date.now();
      if (Date.now() - quietSince >= quietTargetMs) {
        status = 'ready';
        break;
      }
    } else {
      quietSince = null;
    }
    if (Date.now() - t0 >= limitMs) break;
    await sleep(stepPollMs);
  }

  const waitedMs = Date.now() - t0;
  const title = (lastMainTitle || lastPageTitle || '').trim();
  if (dismissed > 0) steps.push(`the Problems box closed ${dismissed} time(s) during project load`);
  if (status === 'ready') {
    steps.push(`project loaded (${JSON.stringify(title)}, ${waitedMs} ms)`);
  } else if (status === 'timeout') {
    steps.push(`project load wait timed out after ${waitedMs} ms (title ${JSON.stringify(title)}, state ${lastSnap?.state ?? null})`);
  }
  return {
    ready: status === 'ready',
    status,
    dismissed,
    title,
    waitedMs,
    snapshot: lastSnap,
  };
}

/** the scene: Welcome closed ("No thanks", then the Default row by a double click), then scene (c) or (d) (Ctrl+O, the project given to the open box),
 *  the plug-in's wasm read and project load completion awaited, one block of the output */
async function runScene({ S, ev, scene, wasmRe, requireAudio = false }) {
  const steps = [];
  const out = { steps, error: null, state: null, welcome: null, reads: [], block: null };
  const retried = async (f) => {
    const t0 = Date.now();
    for (;;) {
      try { return await f(); } catch (e) {
        if (!/ask again/.test(String(e?.message ?? e)) || Date.now() - t0 >= 15000) throw e;
        await sleep(100);
      }
    }
  };
  const windows = async () => parseWindows(await retried(() => ev(SCENE_WINDOWS)));
  const wizard = async () => (await windows()).find((w) => w.cls === SCENE_WIZARD) ?? null;
  const pointAt = async (gx, gy) => {
    const g = await ev(SCENE_GEOMETRY);
    return { x: g.x + (gx + 0.5) * (g.w / g.gw), y: g.y + (gy + 0.5) * (g.h / g.gh) };
  };
  const click = async (gx, gy, clicks = 1) => {
    const c = await pointAt(gx, gy);
    await S('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x, y: c.y, button: 'none', buttons: 0, pointerType: 'mouse' });
    await sleep(60);
    for (let k = 1; k <= clicks; k++) {
      await S('Input.dispatchMouseEvent', { type: 'mousePressed', x: c.x, y: c.y, button: 'left', buttons: 1, clickCount: k, pointerType: 'mouse' });
      await sleep(50);
      await S('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c.x, y: c.y, button: 'left', buttons: 0, clickCount: k, pointerType: 'mouse' });
      await sleep(100);
    }
  };
  const wheel = async (gx, gy, notches, deltaY) => {
    const c = await pointAt(gx, gy);
    for (let i = 0; i < notches; i++) {
      await S('Input.dispatchMouseEvent', { type: 'mouseWheel', x: c.x, y: c.y, deltaX: 0, deltaY, pointerType: 'mouse' });
      await sleep(300);
    }
  };
  const keyDown = (code, k, vk, modifiers) => S('Input.dispatchKeyEvent', { type: 'rawKeyDown', code, key: k, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
  const keyUp = (code, k, vk, modifiers) => S('Input.dispatchKeyEvent', { type: 'keyUp', code, key: k, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
  const key = async (code, k, vk, modifiers = 0) => {
    await keyDown(code, k, vk, modifiers);
    await sleep(40);
    await keyUp(code, k, vk, modifiers);
    await sleep(60);
  };
  const hasProblems = async () => {
    const wins = await windows().catch(() => []);
    if (wins.some(isProblemsWindow)) return true;
    const title = String((await ev('document.title').catch(() => '')) ?? '');
    return PROBLEMS_TITLE_RE.test(title);
  };
  // the engine's "Problems loading the project" box is modal: Enter closes it (its default button), with Escape fallback if it stays
  const dismissProblems = async () => {
    let n = 0;
    for (let i = 0; i < 4 && (await hasProblems()); i++) {
      await ev("document.getElementById('desktop')?.focus({ preventScroll: true }); true").catch(() => {});
      if (i < 2) await key('Enter', 'Enter', 0x0d);
      else await key('Escape', 'Escape', 0x1b);
      await sleep(1000);
      n++;
    }
    return n;
  };
  const ctrlO = async () => {
    await ev("document.getElementById('desktop').focus({ preventScroll: true }); true");
    await sleep(100);
    // the engine reads the Ctrl state from its own key messages: Control goes down first (VK_LCONTROL, as keymap.ts has it)
    await keyDown('ControlLeft', 'Control', 0xa2, 2);
    await sleep(40);
    await keyDown('KeyO', 'o', 79, 2);
    await sleep(40);
    await keyUp('KeyO', 'o', 79, 2);
    await sleep(40);
    await keyUp('ControlLeft', 'Control', 0xa2, 0);
  };
  const untilIdle = async (cond, what) => {
    const t0 = Date.now();
    for (;;) {
      const s = await ev(SNAPSHOT).catch(() => null);
      if (s && (s.state === 'error' || s.state === 'exited')) return s;
      if (s && s.state === 'engine-idle' && (await cond())) return s;
      if (Date.now() - t0 >= SCENE_STEP_LIMIT_MS) throw new Error(`${what}: not within ${SCENE_STEP_LIMIT_MS} ms`);
      await sleep(1000);
    }
  };
  // the play (Issue #1371): Space starts it, PLAY_MS pass. processed is true when quantaWhilePlaying rises, no engine line of the window is a failure, and the state is engine-idle after it
  const play = async () => {
    const before = await ev(AUDIO_DETAIL);
    if (!before) return { processed: false, playFailures: ['no audio output (window.__app.audio is null)'], numbers: null };
    const from = await ev('window.__app.engineLog().length');
    await ev("document.getElementById('desktop').focus({ preventScroll: true }); true");
    await key('Space', ' ', 32);
    await sleep(PLAY_MS);
    const after = await ev(AUDIO_DETAIL).catch(() => null);
    const snap = await ev(SNAPSHOT).catch(() => null);
    const lines = await ev(`window.__app.engineLog().slice(${from})`).catch(() => []);
    const quanta = after ? after.quantaWhilePlaying - before.quantaWhilePlaying : null;
    const nonSilentQuanta = after ? after.nonSilentQuanta - before.nonSilentQuanta : null;
    const playFailures = playFailuresOf({
      lines,
      state: snap?.state ?? null,
      stateNote: snap?.error ? ` (${snap.error.what} [${snap.error.where}])` : '',
      quanta,
      nonSilentQuanta,
      requireAudio,
      note: ` (ctx ${before.ctxState} -> ${after?.ctxState ?? 'none'}, device ${before.deviceState} -> ${after?.deviceState ?? 'none'}, status ${after?.status ?? 'none'})`,
    });
    const numbers = {
      quantaWhilePlaying: quanta,
      nonSilentQuanta,
      outputRms: after?.rms ?? null,
    };
    process.stderr.write(`play: ${JSON.stringify(before)} -> ${JSON.stringify(after)}, state ${snap?.state ?? null}\n`);
    return { processed: playFailures.length === 0, playFailures, numbers };
  };
  try {
    for (let i = 0; i < 4; i++) {
      const r = await ev(SCENE_ROOM);
      if (Math.abs(r.sw - SCENE_ROOM_W) <= 0.5 && Math.abs(r.sh - SCENE_ROOM_H) <= 0.5) break;
      await S('Emulation.setDeviceMetricsOverride', { width: Math.round(r.iw + (SCENE_ROOM_W - r.sw)), height: Math.round(r.ih + (SCENE_ROOM_H - r.sh)), deviceScaleFactor: 1, mobile: false });
      await sleep(1500);
    }
    await sleep(1500);
    const titleBefore = await ev('document.title');
    const w0 = await wizard();
    out.welcome = w0 ? 'listed' : 'none';
    if (w0) {
      steps.push(`the Welcome window at (${w0.x}, ${w0.y}) ${w0.w}x${w0.h}`);
      await click(w0.x + SCENE_NO_THANKS.dx, w0.y + SCENE_NO_THANKS.dy);
      steps.push(`No thanks at guest (${w0.x + SCENE_NO_THANKS.dx}, ${w0.y + SCENE_NO_THANKS.dy})`);
      await sleep(2500);
      await untilIdle(async () => true, 'after No thanks');
      const w1 = await wizard();
      if (w1) {
        await wheel(w1.x + SCENE_LIST.dx, w1.y + SCENE_LIST.dy, 12, -120);
        await wheel(w1.x + SCENE_LIST.dx, w1.y + SCENE_LIST.dy, 3, 120);
        await sleep(400);
        await click(w1.x + SCENE_DEFAULT_ROW.dx, w1.y + SCENE_DEFAULT_ROW.dy, 2);
        steps.push('the Default row, 2 clicks');
      }
    }
    await untilIdle(async () => (await ev('document.title')) !== titleBefore && !(await wizard()), 'the project open');
    steps.push('the project is open (the title changed, the Welcome closed)');
    // bounded quiet settle so a late TMissingPluginsForm ("Problems loading") is dismissed before the first Ctrl+O
    let dismissed = 0;
    const quietStart = Date.now();
    let lastProblemsAt = quietStart;
    while (Date.now() - quietStart < 6000) {
      const n = await dismissProblems();
      if (n > 0) {
        dismissed += n;
        lastProblemsAt = Date.now();
        continue;
      }
      if (Date.now() - lastProblemsAt >= 2000) break;
      await sleep(250);
    }
    if (dismissed) steps.push(`the Problems box closed ${dismissed} time(s) before the scene`);
    const winsBeforeScene = await windows().catch(() => []);
    const titleBeforeScene =
      winsBeforeScene.find((w) => w.cls === SCENE_MAIN_FORM)?.title ||
      String((await ev('document.title').catch(() => '')) ?? '');
    await openProjectInDialog({ S, ev, projectPath: scene.projectPath, ctrlO, dismissProblems, steps });
    const t1 = Date.now();
    let snap = null;
    let sceneDismissed = 0;
    for (;;) {
      sceneDismissed += await dismissProblems().catch(() => 0);
      snap = await ev(SNAPSHOT).catch(() => null);
      if (snap && snap.imageReads.some((r) => wasmRe.test(r.name))) break;
      if (snap && (snap.state === 'error' || snap.state === 'exited')) break;
      if (Date.now() - t1 >= SCENE_STEP_LIMIT_MS) break;
      await sleep(1000);
    }
    if (sceneDismissed > 0) steps.push(`the Problems box closed ${sceneDismissed} time(s) while waiting for the plug-in`);
    const wasmSeen = Boolean(snap && snap.imageReads.some((r) => wasmRe.test(r.name)));
    if (wasmSeen && snap.state !== 'error' && snap.state !== 'exited') {
      const remainingMs = Math.max(15000, SCENE_STEP_LIMIT_MS - (Date.now() - t1));
      await waitForProjectLoad(
        {
          projectPath: scene.projectPath,
          titleBefore: titleBeforeScene,
          readSnapshot: () => ev(SNAPSHOT),
          readWindows: windows,
          readTitle: () => ev('document.title'),
          dismissProblems,
          steps,
        },
        { timeoutMs: Math.min(PROJECT_LOAD_TIMEOUT_MS, remainingMs) },
      );
    }
    snap = await ev(SNAPSHOT).catch(() => null);
    out.state = snap?.state ?? null;
    out.reads = (snap?.imageReads ?? []).map((r) => ({ name: r.name, atMs: num(r.atMs), requested: r.requested === true }));
    steps.push(`reads after the scene: ${out.reads.map((r) => `${r.name} requested=${r.requested}`).join(', ') || 'none'}`);
    // the play is measured once the guest has asked for the plug-in; a state other than engine-idle here is a failure of the play (playFailures), not of the scene
    if (out.reads.some((r) => wasmRe.test(r.name) && r.requested)) {
      out.block = await play();
      steps.push(`the play: ${JSON.stringify(out.block.numbers)}, processed ${out.block.processed}${out.block.playFailures.length ? `, playFailures ${out.block.playFailures.length}` : ''}`);
    }
  } catch (e) {
    out.error = String(e?.message ?? e).slice(0, 1200);
  }
  return out;
}

/** the engine's stop as the log holds it now (engineStopOf). A stopped engine's report reaches the log late (tools/e2e/lib/resilience.mjs stopReport): the "exit code" line is awaited (6 s at most), then 1 s for the engine's stderr line */
async function engineStopNow(ev) {
  const snap = await ev(SNAPSHOT).catch(() => null);
  const lines = () => ev('window.__app.engineLog()').catch(() => []);
  if (snap && (snap.state === 'error' || snap.state === 'exited')) {
    const t0 = Date.now();
    while (!(await lines()).some((l) => /exit code \d+/.test(l)) && Date.now() - t0 < 6000) await sleep(250);
    await sleep(1000);
  }
  return engineStopOf(await lines(), snap?.exit ?? null);
}

/** Writes a deferred fail capture (PNG screenshot + filtered engine log + run summary line) once a target's final outcome fails. */
export function emitFailCapture(capture, { stderr = (s) => process.stderr.write(s), writeFile = fs.writeFileSync } = {}) {
  if (!capture || typeof capture !== 'object') return false;
  if (capture.png && capture.shotPath) writeFile(capture.shotPath, capture.png);
  if (Array.isArray(capture.logLines) && capture.logLines.length > 0) {
    stderr(`engine log (last ${capture.logLines.length}, routine probes/memory-usage filtered):\n${capture.logLines.join('\n')}\n`);
  }
  if (capture.runLine) stderr(capture.runLine);
  return true;
}

/** Runs one plug-in target across scene (c) candidates and optional scene (d) fallback, deferring non-stop candidate fail dumps/screenshots until the target's final outcome fails so a plugin that passes on a later candidate never pollutes stderr or leaves .tmp-plugin-run-fail-*.png behind. */
export async function selectTargetAttempt({
  pluginName,
  pluginKind = null,
  audioRequired = null,
  candidates,
  scene,
  formatSceneFile = (p) => p,
  attemptCandidate,
  attemptFallback,
  emitCapture = emitFailCapture,
}) {
  const withScene = (r, sceneKind, sceneFile, candidatesTried) => ({ ...r, sceneKind, sceneFile, candidatesTried });
  if (scene === 'd') return (await attemptFallback(0)).row;
  let pendingFail = null;
  const needAudible = audioRequired === true;
  // Retry ONLY past silence-only rows (never past engineStop, scene error, or non-silence play failures)
  const accept = needAudible
    ? (r) => Boolean(r?.instantiated && !isSilenceOnlyFailure(r))
    : (r) => Boolean(r?.instantiated);
  const deferredByCand = new Map();
  let triedCount = 0;
  const { index, row, last } = await firstAsking(candidates, (p) => {
    triedCount++;
    pendingFail = null;
    return attemptCandidate(p, {
      deferNonStopFail: true,
      onDeferredFail: (cap) => {
        pendingFail = cap;
        deferredByCand.set(p, cap);
      },
    });
  }, { accept });
  if (index >= 0) {
    if (needAudible && isSilenceOnlyFailure(row)) {
      emitCapture(deferredByCand.get(candidates[index]) ?? null);
    }
    return withScene(row, 'c', formatSceneFile(candidates[index]), triedCount);
  }
  if (scene === 'c') {
    if (last === null) return withScene(blankRow(pluginName, `no .flp names ${pluginName} (UTF-16LE or ASCII, at a name boundary) under host-extra/resources or host/resources`, pluginKind, audioRequired), null, null, 0);
    emitCapture(pendingFail);
    return withScene({ ...last, error: `${last.error}; scene (c) tried ${candidates.length} candidate(s)` }, null, null, candidates.length);
  }
  const fallback = await attemptFallback(candidates.length);
  if (fallback.ran === false) emitCapture(pendingFail);
  const r = fallback.row;
  if (r.sceneKind === 'd') return r;
  return { ...r, error: `${r.error}; scene (c) tried ${candidates.length} candidate(s)` };
}

/** one launch: the plug-in's DLL named by `target`, in the scene given ({kind:'c' or 'd', projectPath}), from the navigation to the end of the scene; returns the JSON line's object */
async function measureOnce(port, target, scene, shotDir, { deferNonStopFail = false, onDeferredFail = null, requireAudio = false, allowSilent = false } = {}) {
  const pluginKind = pluginKindOf(target);
  const needAudio = requiresAudioFor({ plugin: target.name, pluginKind }, { requireAudio, allowSilent });
  const out = blankRow(target.name, null, pluginKind, needAudio);
  const wasmRe = wasmReadRe(target.stem);
  const root = fs.mkdtempSync(path.join(repo, '.tmp-plugin-run-'));
  let chrome = null, cdp = null, targetId = null, failCapture = null;
  try {
    chrome = await launchChrome({ profile: path.join(root, 'profile'), extraArgs: ISOLATION });
    cdp = new Cdp(chrome.version.webSocketDebuggerUrl);
    await cdp.opened;
    // Use the throwaway --user-data-dir profile's default context (real disk-backed OPFS, avoiding OTR/Incognito RAM-quota starvation)
    await cdp.send('Browser.setPermission', { permission: { name: 'persistent-storage' }, setting: 'granted', origin: `http://127.0.0.1:${port}` });
    ({ targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' }));
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const S = (method, params) => timed(cdp.send(method, params, sessionId), CDP_TIMEOUT_MS, method);
    const ev = async (expression) => {
      const r = await S('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(`evaluate: ${r.exceptionDetails.text}`);
      return r.result.value;
    };
    await S('Page.enable');
    await S('Emulation.setDeviceMetricsOverride', { width: SCENE_VIEW_START.width, height: SCENE_VIEW_START.height, deviceScaleFactor: 1, mobile: false });
    const nav = await S('Page.navigate', { url: `http://127.0.0.1:${port}/` });
    if (nav.errorText) throw new Error(`navigate: ${nav.errorText}`);
    const navAt = Date.now();
    let snap = null;
    for (;;) {
      snap = await ev(SNAPSHOT).catch(() => null);
      if (snap && (snap.state === 'engine-idle' || snap.state === 'error' || snap.state === 'exited')) break;
      if (Date.now() - navAt >= WAIT_LIMIT_MS) break;
      await sleep(POLL_MS);
    }
    out.elapsedMs = num(snap?.timeline?.idle);
    if (!snap) out.error = `window.__app not readable within ${WAIT_LIMIT_MS} ms`;
    else if (snap.error) out.error = `${snap.error.what} [${snap.error.where}]`;
    else if (snap.state !== 'engine-idle') out.error = `state ${snap.state} at the end (no engine-idle within ${WAIT_LIMIT_MS} ms)`;
    else if (out.elapsedMs === null) out.error = 'the engine is idle but the page has no idle mark';
    if (out.error === null) {
      const sc = await runScene({ S, ev, scene, wasmRe, requireAudio: needAudio });
      out.instantiated = sc.reads.some((r) => wasmRe.test(r.name) && r.requested);
      out.processed = sc.block?.processed === true;
      out.playFailures = sc.block?.playFailures ?? [];
      out.outputRms = sc.block?.numbers?.outputRms ?? null;
      out.nonSilentQuanta = sc.block?.numbers?.nonSilentQuanta ?? null;
      out.quantaWhilePlaying = sc.block?.numbers?.quantaWhilePlaying ?? null;
      out.error = sc.error ?? (out.instantiated ? null : `the guest did not ask for ${target.name} in scene (${scene.kind}) (no ${wasmRe} read with requested=1); state ${sc.state}`);
      process.stderr.write(`scene (${scene.kind}): ${sc.steps.join('; ')}${sc.error ? ` ERROR ${sc.error}` : ''}\n`);
    }
    out.engineStop = await engineStopNow(ev);
    if (out.engineStop) process.stderr.write(formatEngineStopStderr(target.name, out.engineStop));
    if (out.error !== null || !out.processed || out.engineStop !== null) {
      const s = await S('Page.captureScreenshot', { format: 'png' }).catch(() => null);
      const rawLines = await ev('window.__app.engineLog()').catch(() => null);
      const lines = Array.isArray(rawLines) ? selectFailEngineLogLines(rawLines, 40) : null;
      failCapture = {
        png: s ? Buffer.from(s.data, 'base64') : null,
        shotPath: path.join(shotDir, `.tmp-plugin-run-fail-${target.folder.toLowerCase().replace(/\s+/g, '-')}.png`),
        logLines: lines && lines.length > 0 ? lines : null,
        runLine: null,
      };
    }
  } catch (e) {
    out.error = String(e?.message ?? e).slice(0, 1200);
  } finally {
    if (cdp && targetId !== null) await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    if (cdp) await shutdown(chrome, cdp).catch(() => {});
    else if (chrome) chrome.proc.kill('SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  }
  const runLine = `run: ${target.name} (${target.key}) scene (${scene.kind}) ${out.error === null ? 'scene ok' : 'scene error'}, instantiated ${out.instantiated}, processed ${out.processed}, elapsedMs ${out.elapsedMs}\n`;
  const silentRetryable = needAudio && isSilenceOnlyFailure(out);
  if (deferNonStopFail && out.engineStop === null && (!out.instantiated || silentRetryable)) {
    const deferred = failCapture ? { ...failCapture, runLine } : { png: null, shotPath: null, logLines: null, runLine };
    onDeferredFail?.(deferred);
    process.stderr.write(silentRetryable
      ? `scene (${scene.kind}) candidate silent (${target.name}): nonSilentQuanta=${out.nonSilentQuanta ?? 'null'}, trying next candidate\n`
      : `scene (${scene.kind}) candidate skipped (${target.name}): did not ask for plugin\n`);
  } else {
    if (failCapture) emitFailCapture(failCapture);
    process.stderr.write(runLine);
  }
  return out;
}

/** the loop of scene (c) (Issue #1524; GHS-08/PIN-05): one attempt per candidate, in order; ends at the first candidate accepted by `accept` (default: `r.instantiated`), falling back to the first instantiated candidate if none matched `accept`. */
export async function firstAsking(candidates, attempt, { accept = (r) => Boolean(r?.instantiated) } = {}) {
  let last = null;
  let firstInst = null;
  for (let i = 0; i < candidates.length; i++) {
    const r = await attempt(candidates[i]);
    if (r?.instantiated) {
      if (accept(r)) return { index: i, row: r, last: r };
      if (!firstInst) firstInst = { index: i, row: r };
    }
    last = r;
  }
  if (firstInst) return { index: firstInst.index, row: firstInst.row, last: last ?? firstInst.row };
  return { index: -1, row: null, last };
}

/** scene (d) (Issue #1524): the project made from a template (or demo project for generators, sceneProjectFor), opened as scene (c) opens its project; returns { ran, row } */
async function measureSceneD(port, t, roots, workDir, tried, audioOpts = {}, presetOpts = {}) {
  const kind = pluginKindOf(t);
  const isExternal = Boolean(t.isExternal);
  const slotLabel = kind === 'generator' ? 'channel rack generator plug-in' : 'mixer insert plug-in';
  const audioRequired = requiresAudioFor({ plugin: t.name, pluginKind: kind }, audioOpts);
  let made;
  try {
    made = sceneProjectFor(t.name, roots, workDir, { kind, isExternal, ...presetOpts });
  } catch (e) {
    const errMsg = String(e?.message ?? e).slice(0, 1200);
    process.stderr.write(`scene (d) for ${t.name}: ERROR ${errMsg}\n`);
    return { ran: false, row: { ...blankRow(t.name, errMsg, kind, audioRequired), sceneKind: null, sceneFile: null, candidatesTried: tried } };
  }
  if (!made) {
    const where = kind === 'generator' ? 'Data/Templates or Data/Demo projects' : 'Data/Templates';
    return { ran: false, row: { ...blankRow(t.name, `no project under host-extra/resources or host/resources (${where}) has a ${slotLabel} to rename to ${t.name}`, kind, audioRequired), sceneKind: null, sceneFile: null, candidatesTried: tried } };
  }
  const noteSuffix = made.notes
    ? `; isolated pattern #${made.notes.pattern} (${made.notes.noteCount} notes -> channel ${made.notes.channelId}, Pattern mode)`
    : '';
  if (isExternal) {
    const presetLabel = made.presetSource && path.isAbsolute(made.presetSource) ? path.relative(repo, made.presetSource) : (made.presetSource ?? '<preset>');
    process.stderr.write(`scene (d) for ${t.name}: ${path.relative(repo, made.template)}, its first ${slotLabel} replaced with Fruity Wrapper VST3 preset (${presetLabel}, EV_NEW_PLUGIN 212 + EV_PLUGIN_PARAMS 213 preserved${noteSuffix})\n`);
  } else {
    process.stderr.write(`scene (d) for ${t.name}: ${path.relative(repo, made.template)}, its first ${slotLabel} renamed (EV_NEW_PLUGIN 212 preserved, EV_PLUGIN_PARAMS 213 stripped${noteSuffix})\n`);
  }
  const r = await measureOnce(port, t, { kind: 'd', projectPath: made.project }, repo, audioOpts);
  return { ran: true, row: { ...r, sceneKind: r.instantiated ? 'd' : null, sceneFile: null, candidatesTried: tried } };
}

/** one plug-in's line (Issue #1524): scene (c) over the candidates (the first that asks for the plug-in is kept, retrying later candidates when audio is required and earlier ones are silent), then scene (d) when the scene is auto and no candidate asks */
async function measureTarget(port, t, roots, scene, workDir, audioOpts = {}, presetOpts = {}) {
  const pluginKind = pluginKindOf(t);
  const audioRequired = requiresAudioFor({ plugin: t.name, pluginKind }, audioOpts);
  const cands = scene === 'd' ? [] : candidatesFor(t.name, roots, MAX_CANDIDATES);
  if (scene !== 'd') {
    process.stderr.write(`scene (c) for ${t.name}: ${cands.length ? cands.map((p) => path.relative(repo, p)).join(' | ') : 'no .flp names it (UTF-16LE or ASCII, at a name boundary) under host-extra/resources or host/resources'}\n`);
  }
  return selectTargetAttempt({
    pluginName: t.name,
    pluginKind,
    audioRequired,
    candidates: cands,
    scene,
    formatSceneFile: (p) => path.relative(repo, p),
    attemptCandidate: (p, opts) => measureOnce(port, t, { kind: 'c', projectPath: p }, repo, { ...opts, ...audioOpts }),
    attemptFallback: async (tried) => {
      if (scene !== 'd') {
        process.stderr.write(`scene (d) for ${t.name}: ${cands.length ? `no candidate of ${cands.length} asked for it` : 'no candidate names it'}\n`);
      }
      return measureSceneD(port, t, roots, workDir, tried, audioOpts, presetOpts);
    },
  });
}

/** parses CLI arguments: `<bundleDir> <plugin> [<plugin> ...] [--scene c|d|auto] [--require-audio|--allow-silent]` */
export function parseCliArgs(argv) {
  const [bundleArg, ...rest] = argv;
  const names = [];
  let scene = 'auto';
  let requireAudio = false;
  let allowSilent = false;
  let error = null;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--scene') {
      if (SCENES.includes(rest[i + 1])) scene = rest[++i];
      else error = `invalid --scene value: ${rest[i + 1] ?? '(missing)'}`;
    } else if (arg === '--require-audio') {
      requireAudio = true;
    } else if (arg === '--allow-silent') {
      allowSilent = true;
    } else if (arg.startsWith('--')) {
      error = `unknown option: ${arg}`;
    } else {
      names.push(arg);
    }
  }
  if (!error && requireAudio && allowSilent) error = '--require-audio and --allow-silent cannot be used together';
  if (!error && (!bundleArg || names.length === 0)) error = 'missing bundle directory or plugin name';
  return { bundleArg, names, scene, requireAudio, allowSilent, error };
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.error) {
    process.stderr.write('usage: node tools/plugin-run/run.mjs <absolute path to the bundle directory raw/<name>> <plugin name> [<plugin name> ...] [--scene c|d|auto] [--require-audio|--allow-silent]\n');
    process.exit(64);
  }
  let targets;
  try {
    targets = resolveNames(cli.names);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
  if (cli.allowSilent) {
    const disallowed = targets.filter((t) => pluginKindOf(t) === 'generator' && !isSilentUtilityPlugin(t.name));
    if (disallowed.length > 0) {
      process.stderr.write(`--allow-silent is restricted to non-audio utility plugins; ${disallowed.map((t) => JSON.stringify(t.name)).join(', ')} must produce audio\n`);
      process.exit(64);
    }
  }
  const audioOpts = { requireAudio: cli.requireAudio, allowSilent: cli.allowSilent };
  const bundleDir = path.resolve(cli.bundleArg);
  const BUNDLE = path.basename(bundleDir);
  const brDir = path.resolve(bundleDir, '..', '..', 'br', BUNDLE);
  const outDir = path.resolve(bundleDir, '..', '..', '..');
  const roots = [path.join(outDir, 'host-extra', 'resources'), path.join(outDir, 'host', 'resources')];
  const top = fs.mkdtempSync(path.join(repo, '.tmp-plugin-run-'));
  const assets = path.join(top, 'assets');
  let server = null;
  let ok = true;
  try {
    if (!fs.existsSync(brDir)) throw new Error(`no ${brDir}: the brotli directory of the bundle must be next to raw/`);
    stageAssets({ rawDir: bundleDir, brDir, assets, bundle: BUNDLE });
    process.env.SS_ASSETS_DIR = assets;
    const vite = await import(pathToFileURL(createRequire(path.join(appDir, 'package.json')).resolve('vite')).href);
    const port = await freePort();
    server = await vite.preview({ root: appDir, logLevel: 'silent', preview: { host: '127.0.0.1', port, strictPort: true } });
    const presetOpts = { bundleDir, brDir };
    for (const t of targets) {
      const r = await measureTarget(port, t, roots, cli.scene, top, audioOpts, presetOpts);
      process.stdout.write(`${JSON.stringify(r)}\n`);
      if (!passes(r)) ok = false;
    }
  } catch (e) {
    process.stderr.write(`${String(e?.message ?? e).split('\n')[0]}\n`);
    ok = false;
  } finally {
    if (server) await server.close().catch(() => {});
    fs.rmSync(top, { recursive: true, force: true });
    process.stderr.write(`loadavg ${os.loadavg().map((x) => x.toFixed(2)).join(' ')}, nproc ${os.cpus().length}\n`);
  }
  process.exitCode = ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
