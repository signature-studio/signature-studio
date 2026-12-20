// visual/diag-right-click-playlist-frame: a diagnosis, not a judgement (Issue #2644): ok is always true. The drop-down of the Playlist (right-click on the playlist)
// under the default theme, read against the 2 device px frame rule of the Settings window (desk-gl.ts mode 4, worker.ts updateContrastFrames).
// The notes give (a) the compositor's line of its lid (class, layered, premultiplied, alpha, key, glass, region), (b) whether the frame applies to it and why not,
// (c) the 12 luminances of the top side from the outside (index 0 = y of the top edge - 6) to the inside (index 11), and the rows sideReading counts as frame,
// (d) the top-level windows that cross the 6 device px above the top edge, in drawing order (1 = bottom), by the method of visual/theme-dedzii-light-edge-probe.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, picture } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { currentDpr, ensure, openWindow, sideProfile, sideReading } from '../../lib/visual.mjs';

const BAND_PX = 6;
const WINDOWS_LIMIT_MS = 60000;
// one line of the compositor's description (ss_desk.c build_desc): the flags sit between the style and ` alpha <value> key <hex> class`
const LINE = /^lid (\d+) at \((-?\d+), (-?\d+)\) (\d+)x(\d+) style 0x[0-9a-f]+(.*) alpha (\d+) key ([0-9a-f]{6}) class "([^"]*)" title "([^"]*)"$/;
// the lids whose frame is drawn (worker.ts updateContrastFrames: the class TMIDIForm only)
const FRAME_LIDS = /^lid (\d+) [^"\n]* class "TMIDIForm" title /gm;
const median = (a) => { const s = [...a].sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; };
const yesNo = (v) => (v ? 'yes' : 'no');

/** the compositor's description, the text that guest.windows() parses; read whole here, because the flags of a line are needed */
async function describeText(guest) {
  const t0 = Date.now();
  for (;;) {
    try {
      return await guest.ev('(async () => (await window.__app.deskDumpBase64(false)).windows)()', WINDOWS_LIMIT_MS);
    } catch (e) {
      if (!/ask again/.test(String(e?.message ?? e)) || Date.now() - t0 >= WINDOWS_LIMIT_MS) throw e;
      await sleep(100);
    }
  }
}

function rowOf(text, lid) {
  const line = text.split('\n').find((l) => l.startsWith(`lid ${lid} `));
  const m = line === undefined ? null : LINE.exec(line);
  if (!m) return null;
  const flags = m[6];
  return {
    line, cls: m[9], title: m[10], alpha: Number(m[7]), key: m[8],
    layered: / layered/.test(flags), premultiplied: / premultiplied/.test(flags), alphaFlag: / alpha/.test(flags), keyFlag: / key/.test(flags),
    glass: / glass\(/.test(flags), region: / region\(/.test(flags),
  };
}

/** the reasons the frame of desk-gl.ts (framed) does not apply: the class is not a frame target, or the window is layered, glass, or has a region */
function frameReasons(row, lid, text) {
  const targets = new Set(Array.from(text.matchAll(FRAME_LIDS), (m) => Number(m[1])));
  const why = [];
  if (!targets.has(lid)) why.push(`class ${row.cls} is not a frame target (worker.ts: TMIDIForm only)`);
  if (row.layered) why.push('layered');
  if (row.glass) why.push('glass');
  if (row.region) why.push('region (the window region is missing a part)');
  return why;
}

/** the rows of the top side (index 4 to 9) that sideReading counts as frame: each row is tested alone, at its own index, between the two plateaus, by sideReading itself */
function countedRows(p) {
  const outer = median(p.slice(0, 4)), inner = median(p.slice(8, 12));
  const alone = (i) => {
    const q = [outer, outer, outer, outer, outer, outer, outer, inner, inner, inner, inner, inner];
    q[i] = p[i];
    return sideReading(q).frame === 1;
  };
  return [4, 5, 6, 7, 8, 9].filter((i) => alone(i));
}

/** the band of the top side: the BAND_PX device px above the top edge, over the window's width (the band of visual/theme-dedzii-light-edge-probe) */
const topBand = (r) => ({ x: r.x, y: r.y - BAND_PX, w: r.w, h: BAND_PX });

/** the top-level windows other than the drop-down that cross the band, in drawing order (1 = bottom); samples: the window covers the middle column of the top edge */
function bandCrossers(wins, lid, r) {
  const b = topBand(r);
  const mx = Math.round(r.x + r.w / 2);
  return wins
    .map((x, i) => ({ ...x, order: i + 1 }))
    .filter((x) => x.lid !== lid && x.x < b.x + b.w && x.x + x.w > b.x && x.y < b.y + b.h && x.y + x.h > b.y)
    .map((x) => ({ ...x, samples: x.x <= mx && mx < x.x + x.w }));
}

async function measure(ctx) {
  const { guest } = ctx;
  const did = await ensure(ctx);
  const w = await openWindow(guest, 'right-click-playlist');
  try {
    await sleep(1500);
    const wins = await guest.windows();
    const lid = wins.find((x) => !w.base.has(x.lid) && x.cls === w.cls && x.x === w.rect.x && x.y === w.rect.y && x.w === w.rect.w && x.h === w.rect.h)?.lid;
    if (lid === undefined) throw new Error(`the drop-down ${w.cls} ${JSON.stringify(w.rect)} is not in the window table`);
    const text = await describeText(guest);
    const row = rowOf(text, lid);
    if (!row) throw new Error(`no compositor line for lid ${lid}`);
    const reasons = frameReasons(row, lid, text);
    const pic = await picture(guest);
    const top = sideProfile(pic, w.rect, 'top');
    const reading = top ? sideReading(top) : null;
    const rows = top ? countedRows(top) : [];
    const y0 = w.rect.y - BAND_PX;
    const crossers = bandCrossers(wins, lid, w.rect);
    return {
      did, lid, row, reasons, dpr: await currentDpr(guest), rect: w.rect, windows: wins.length, top, reading, rows, y0, crossers,
      mx: Math.round(w.rect.x + w.rect.w / 2),
    };
  } finally {
    await closeNew(guest, w.base);
  }
}

function notesOf(m) {
  const { row, rect } = m;
  const band = `(d) top outer band (y ${m.y0} to ${m.y0 + BAND_PX - 1})`;
  const crossing = m.crossers.length
    ? m.crossers.map((x) => `${band}: lid ${x.lid} ${x.cls} rect (x ${x.x}, y ${x.y}, w ${x.w}, h ${x.h}), drawn ${x.order} of ${m.windows} (1 = bottom), covers the sampled column x ${m.mx}: ${yesNo(x.samples)}`)
    : [`${band}: no other window crosses it (the desk or the compositor background)`];
  return [
    `set ${m.did.join('; ') || 'none (the state as it is)'}; drop-down ${row.cls} "${row.title}" lid ${m.lid} ${JSON.stringify(rect)}; dpr ${m.dpr}`,
    `(a) compositor line of lid ${m.lid}: class ${row.cls}; layered ${yesNo(row.layered)}; premultiplied ${yesNo(row.premultiplied)}; alpha flag ${yesNo(row.alphaFlag)} (alpha ${row.alpha}); key flag ${yesNo(row.keyFlag)} (key ${row.key}); glass ${yesNo(row.glass)}; region ${yesNo(row.region)}`,
    `(a) line as described: ${JSON.stringify(row.line)}`,
    `(b) frame target: ${yesNo(m.reasons.length === 0)}${m.reasons.length ? `; not applied because: ${m.reasons.join(', ')}` : ''}`,
    m.top
      ? `(c) top side, 12 luminances from the outside (index 0 = y ${m.y0}, index 5 = y ${m.y0 + 5}) to the inside (index 11 = y ${m.y0 + 11}): [${m.top.map((v) => Math.round(v)).join(', ')}]`
      : '(c) top side: no outside to read (null profile)',
    m.reading
      ? `(c) sideReading: frame ${m.reading.frame}, contrast ${m.reading.contrast}, band ${m.reading.band}; rows counted as frame: ${m.rows.map((i) => `index ${i} (y ${m.y0 + i})`).join(', ') || '-'}`
      : '(c) sideReading: not measured',
    ...crossing,
  ];
}

async function run(ctx) {
  let m;
  try {
    m = await measure(ctx);
  } catch (err) {
    const message = String(err?.message ?? err);
    return { ok: true, engineState: (await ctx.guest.state().catch(() => null))?.state ?? null, notes: [`not measured: ${message.slice(0, 300)}`], results: { error: message } };
  }
  const results = {
    lid: m.lid, row: m.row, reasons: m.reasons, rect: m.rect, dpr: m.dpr, top: m.top, reading: m.reading, frameRows: m.rows, crossers: m.crossers.map((x) => ({ lid: x.lid, cls: x.cls, order: x.order, x: x.x, y: x.y, w: x.w, h: x.h, samples: x.samples })),
  };
  return { ok: true, engineState: (await ctx.guest.state().catch(() => null))?.state ?? null, notes: notesOf(m), results };
}

export default defineScenario({
  id: 'visual/diag-right-click-playlist-frame',
  covers: [],
  displays: ['4k-dpr1'],
  run,
});
