// plugins/plugin-database-reopen-trace (Issue #2413): the stage of one page at which the engine takes the Plugin database's Installed listing (the enum-dir line under
// Installed, Issue #1550). Three stages, in one page, with the window-API trace on: A, the Plugin database is opened from the picker (1st time); B, Installed is expanded
// (installedRowsShown's operation); C, the Plugin database is closed in the Browser (Installed and its parent collapsed by ArrowLeft, the picture checked) and opened again (2nd time).
// Each stage reads only the engine log's lines that it added. The listing is the result, not a condition: ok needs the three stages to run and the close to show in the picture.
// No product code is changed here (the fix is a later Issue, once the stage is known).
import { defineScenario } from '../../lib/scenario.mjs';
import { pixelHashRegion } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { INSTALLED, installedRowsShown, openPluginDatabase } from '../../lib/plugins.mjs';

const BROWSER = { x: 0, y: 82, w: 372, h: 300 };
const TRACE_BODY_LINES = 40;
const FILE_APIS = ['FindFirstFileW', 'FindFirstFileExW', 'FindNextFileW', 'GetFileAttributesW', 'GetFileAttributesExW', 'CreateFileW'];
const FILE_API_LINE = new RegExp(`window-api: (?:${FILE_APIS.join('|')})\\b`);
const WINDOW_API_LINE = /window-api: /;
const ENUM_DIR = /enum-dir: (\d+) "([^"]*)"/;
const UNDER_INSTALLED = /plugin database[\\/]+installed[\\/]/i;
const ENUM_ENTRIES = /enum-dir-entries: \d+/;
const FILE_TRACE = /(?:vfs-(?:open|attr|read)|missing-path): /;

const logLength = (guest) => guest.ev('window.__app.engineLog().length');
const logFrom = (guest, n) => guest.ev(`window.__app.engineLog().slice(${Number(n)})`);

/** the counts of one stage's new lines, its notes (the counts, the Installed listings' paths, and the window-API lines: at most TRACE_BODY_LINES of them) */
export function stageReport(name, lines) {
  const enumLines = lines.map((l) => ENUM_DIR.exec(l)).filter(Boolean);
  const installed = enumLines.filter((m) => UNDER_INSTALLED.test(m[2]));
  const windowLines = lines.filter((l) => WINDOW_API_LINE.test(l));
  const counts = {
    lines: lines.length,
    enumAll: enumLines.length,
    enumInstalled: installed.length,
    entries: lines.some((l) => ENUM_ENTRIES.test(l)),
    windowApi: windowLines.length,
    fileApi: windowLines.filter((l) => FILE_API_LINE.test(l)).length,
    fileTrace: lines.filter((l) => FILE_TRACE.test(l)).length,
  };
  const paths = installed.slice(0, 5).map((m) => m[2]);
  const head = `${name}: ${counts.lines} new log line(s); enum-dir lines under Installed: ${counts.enumInstalled} of ${counts.enumAll}; enum-dir-entries line: ${counts.entries ? 'yes' : 'no'}; window-api file-API lines (${FILE_APIS.join(', ')}): ${counts.fileApi} of ${counts.windowApi} window-api line(s); vfs-open/attr/read and missing-path lines: ${counts.fileTrace}`;
  const listed = paths.length ? [`${name}: Installed listing path(s): ${paths.join(' | ')}`] : [];
  const body = windowLines.slice(0, TRACE_BODY_LINES).map((l) => `${name} window-api: ${l}`);
  return { counts, notes: [head, ...listed, ...body] };
}

/** closes the Plugin database in the Browser: Installed is selected, then ArrowLeft collapses it, moves to its parent and collapses that; the Browser's picture is read after each step.
 *  closed: the picture after the last step differs from the picture before the first one (the Installed rows are no longer drawn) */
async function closeDatabase(guest) {
  await guest.click(INSTALLED.x, INSTALLED.y);
  await sleep(400);
  const before = await pixelHashRegion(guest, BROWSER);
  const steps = [];
  let prev = before;
  for (let k = 0; k < 3; k++) {
    await guest.key('ArrowLeft', 'ArrowLeft', 37);
    await sleep(800);
    const h = await pixelHashRegion(guest, BROWSER);
    steps.push(h !== prev);
    prev = h;
  }
  return { closed: prev !== before, steps };
}

export default defineScenario({
  id: 'plugins/plugin-database-reopen-trace',
  covers: [],
  displays: ['4k-dpr1'],
  expectFail: null,
  async run({ guest }) {
    const notes = [];
    const results = {};
    await guest.ev('window.__app.windowApiTrace(true)');
    try {
      const aFrom = await logLength(guest);
      const dbA = await openPluginDatabase(guest);
      const a = stageReport('A (Plugin database opened, 1st time)', await logFrom(guest, aFrom));
      notes.push(...a.notes);
      results.a = { opened: dbA.opened, ...a.counts };
      if (!dbA.opened) {
        notes.push(`B and C are not run: the picker or the Plugin database item was not found (${dbA.error})`);
        return { ok: false, engineState: (await guest.state())?.state ?? null, notes, results };
      }

      const bFrom = await logLength(guest);
      const rows = await installedRowsShown(guest);
      const b = stageReport(`B (Installed expanded; rows drawn ${rows})`, await logFrom(guest, bFrom));
      notes.push(...b.notes);
      results.b = { rowsDrawn: rows, ...b.counts };

      const cFrom = await logLength(guest);
      const close = await closeDatabase(guest);
      const dbC = await openPluginDatabase(guest);
      const c = stageReport(`C (closed ${close.closed}, steps ${close.steps.join('/')}; opened again ${dbC.opened})`, await logFrom(guest, cFrom));
      notes.push(...c.notes);
      results.c = { closed: close.closed, steps: close.steps, reopened: dbC.opened, ...c.counts };

      const ok = close.closed && dbC.opened;
      notes.push(`ok ${ok}: picker and Plugin database item found in A and C (${dbA.opened}, ${dbC.opened}); Installed expanded in B; closed in C by the picture (${close.closed})`);
      return { ok, engineState: (await guest.state())?.state ?? null, notes, results };
    } finally {
      await guest.ev('window.__app.windowApiTrace(false)');
    }
  },
});
