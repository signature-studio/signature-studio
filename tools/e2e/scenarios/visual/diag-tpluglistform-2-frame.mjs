// visual/diag-tpluglistform-2-frame: a diagnosis, not a judgement (Issue #2816): ok is always true. The plugin list opened by Alt+F8 (the 2nd TPlugListForm, the window of
// visual/window-tpluglistform-2-edge) under the default theme, read the way that judgement reads it (edgeReadings, with the picture taken before the window opens).
// The notes give (a) the compositor's line of its lid (class, layered, premultiplied, alpha, key, glass, region), (b) whether the frame applies to it and why not,
// (c) the 12 luminances of the top side from the outside (index 0 = y of the top edge - 6) to the inside (index 11), and the rows sideReading counts as frame,
// (d) the top-level windows that cross the 6 device px above the top edge, in drawing order (1 = bottom), (e) the contrast, frame and band of each side, and the sides outside the standard,
// and (f) the 6 device px inside each side (the luminances from the edge inward), which are in the picture even where the outside is not.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, picture } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { EDGE_MIN_CONTRAST, currentDpr, edgeReadings, ensure, openWindow, sideProfile, sideReading } from '../../lib/visual.mjs';

const TAIL = 'tpluglistform-2';
const BAND_PX = 6;
const WINDOWS_LIMIT_MS = 60000;
// visual.mjs EDGE_UNCHANGED_DELTA (not exported): an outside pixel that the window did not change is background that was there before it opened
const UNCHANGED_DELTA = 1;
const SIDES = ['left', 'right', 'top', 'bottom'];
// one line of the compositor's description (ss_desk.c build_desc): the flags sit between the style and ` alpha <value>` key <hex> class
const LINE = /^lid (\d+) at \((-?\d+), (-?\d+)\) (\d+)x(\d+) style 0x[0-9a-f]+(.*) alpha (\d+) key ([0-9a-f]{6}) class "([^"]*)" title "([^"]*)"$/;
// the lids whose frame is drawn (worker.ts updateContrastFrames: the classes TMIDIForm and TPlugListForm)
const FRAME_LIDS = /^lid (\d+) [^"\n]* class "(?:TMIDIForm|TPlugListForm)" title /gm;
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

/** the reasons the frame of desk-gl.ts (framed) does not apply: the class is not a frame target, or the window is layered or has a region */
function frameReasons(row, lid, text) {
  const targets = new Set(Array.from(text.matchAll(FRAME_LIDS), (m) => Number(m[1])));
  const why = [];
  if (!targets.has(lid)) why.push(`class ${row.cls} is not a frame target (worker.ts: classes TMIDIForm and TPlugListForm)`);
  if (row.layered) why.push('layered');
  if (row.region) why.push('region (the window region is missing a part)');
  return why;
}

/** the rows of a side (index 4 to 9) that sideReading counts as frame, by the same rule as its loop (an outside row that the window did not change is not counted) */
function countedRows(p, bp) {
  const outer = median(p.slice(0, 4)), inner = median(p.slice(8, 12));
  const hasBefore = Array.isArray(bp) && bp.length === p.length && p.slice(6).some((v, k) => Math.abs(v - bp[6 + k]) > UNCHANGED_DELTA);
  const unchanged = (i) => hasBefore && i < 6 && Math.abs(p[i] - bp[i]) <= UNCHANGED_DELTA;
  return [4, 5, 6, 7, 8, 9].filter((i) => !unchanged(i) && Math.abs(p[i] - outer) > 8 && Math.abs(p[i] - inner) > 8);
}

/** the band of the top side: the BAND_PX device px above the top edge, over the window's width (the band of visual/theme-dedzii-light-edge-probe) */
const topBand = (r) => ({ x: r.x, y: r.y - BAND_PX, w: r.w, h: BAND_PX });

/** the top-level windows other than the window that cross the band, in drawing order (1 = bottom); samples: the window covers the middle column of the top edge */
function bandCrossers(wins, lid, r) {
  const b = topBand(r);
  const mx = Math.round(r.x + r.w / 2);
  return wins
    .map((x, i) => ({ ...x, order: i + 1 }))
    .filter((x) => x.lid !== lid && x.x < b.x + b.w && x.x + x.w > b.x && x.y < b.y + b.h && x.y + x.h > b.y)
    .map((x) => ({ ...x, samples: x.x <= mx && mx < x.x + x.w }));
}

/** the 6 device px inside one side, from the edge inward (the indices 6 to 11 of sideProfile, read here where the outside lies beyond the picture); null when a pixel is outside the picture */
function insideOf(pic, rect, side) {
  const vert = side === 'left' || side === 'right';
  const mx = Math.round(rect.x + rect.w / 2), my = Math.round(rect.y + rect.h / 2);
  const E = { left: rect.x, right: rect.x + rect.w, top: rect.y, bottom: rect.y + rect.h }[side];
  const forward = side === 'left' || side === 'top';
  const pts = Array.from({ length: 6 }, (_, i) => {
    const d = forward ? E + i : E - 1 - i;
    return vert ? [d, my] : [mx, d];
  });
  if (pts.some(([x, y]) => x < 0 || y < 0 || x >= pic.w || y >= pic.h)) return null;
  return pts.map(([x, y]) => {
    const k = y * pic.stride + 4 * x;
    return Math.round(0.299 * pic.bytes[k] + 0.587 * pic.bytes[k + 1] + 0.114 * pic.bytes[k + 2]);
  });
}

/** one side as the judgement reads it: the profile, sideReading with the before profile, the raw contrast, and the rules it fails (sideReading's sharp) */
function sideOf(pic, before, rect, side) {
  const p = sideProfile(pic, rect, side);
  if (!p) return { side, measured: false };
  const bp = before && before.w === pic.w && before.h === pic.h ? sideProfile(before, rect, side) : null;
  const r = sideReading(p, bp);
  const rawContrast = median(p.slice(8, 12)) - median(p.slice(0, 4));
  const rows = countedRows(p, bp);
  const off = [];
  if (Math.abs(rawContrast) < EDGE_MIN_CONTRAST) off.push(`contrast below ${EDGE_MIN_CONTRAST}`);
  if (r.frame > 2) off.push('frame above 2');
  if (r.band > 2) off.push('band above 2');
  return { side, measured: true, contrast: r.contrast, rawContrast, frame: r.frame, band: r.band, sharp: r.sharp, off, profile: p, rows, rowsAgree: rows.length === r.frame };
}

async function measure(ctx) {
  const { guest } = ctx;
  const did = await ensure(ctx);
  const before = await picture(guest);
  const w = await openWindow(guest, TAIL);
  try {
    await sleep(1500);
    const wins = await guest.windows();
    const lid = wins.find((x) => !w.base.has(x.lid) && x.cls === w.cls && x.x === w.rect.x && x.y === w.rect.y && x.w === w.rect.w && x.h === w.rect.h)?.lid;
    if (lid === undefined) throw new Error(`the window ${w.cls} ${JSON.stringify(w.rect)} is not in the window table`);
    const text = await describeText(guest);
    const row = rowOf(text, lid);
    if (!row) throw new Error(`no compositor line for lid ${lid}`);
    const reasons = frameReasons(row, lid, text);
    const pic = await picture(guest);
    const judged = edgeReadings(pic, w.rect, before).sharp;
    const sides = Object.fromEntries(SIDES.map((s) => [s, sideOf(pic, before, w.rect, s)]));
    const inside = Object.fromEntries(SIDES.map((s) => [s, insideOf(pic, w.rect, s)]));
    return {
      did, lid, row, reasons, dpr: await currentDpr(guest), rect: w.rect, windows: wins.length, judged, sides, inside,
      y0: w.rect.y - BAND_PX, crossers: bandCrossers(wins, lid, w.rect), mx: Math.round(w.rect.x + w.rect.w / 2),
    };
  } finally {
    await closeNew(guest, w.base);
  }
}

const sideLine = (s, r) => {
  if (!r.measured) return `(e) ${s}: no outside to read (not judged)`;
  const verdict = r.off.length ? `outside the standard: ${r.off.join(', ')}` : 'inside the standard';
  return `(e) ${s}: contrast ${r.contrast}, frame ${r.frame}, band ${r.band}; sharp ${yesNo(r.sharp)}; ${verdict}`;
};

function notesOf(m) {
  const { row, rect, sides, judged, inside } = m;
  const top = sides.top;
  const band = `(d) top outer band (y ${m.y0} to ${m.y0 + BAND_PX - 1})`;
  const offPicture = m.y0 < 0 ? ' (the band lies beyond the picture: the top edge is at the picture top)' : '';
  const crossing = m.crossers.length
    ? m.crossers.map((x) => `${band}: lid ${x.lid} ${x.cls} rect (x ${x.x}, y ${x.y}, w ${x.w}, h ${x.h}), drawn ${x.order} of ${m.windows} (1 = bottom), covers the sampled column x ${m.mx}: ${yesNo(x.samples)}`)
    : [`${band}: no other window crosses it (the desk or the compositor background)${offPicture}`];
  const measured = SIDES.filter((s) => sides[s].measured);
  const outside = measured.filter((s) => !sides[s].sharp);
  const judgedNote = measured.length < 2 ? '; no side is judged: fewer than 2 sides have an outside to read (the window fills the picture, its outsides lie beyond it)' : '';
  return [
    `set ${m.did.join('; ') || 'none (the state as it is)'}; window ${row.cls} "${row.title}" lid ${m.lid} ${JSON.stringify(rect)}; dpr ${m.dpr}`,
    `(a) compositor line of lid ${m.lid}: class ${row.cls}; layered ${yesNo(row.layered)}; premultiplied ${yesNo(row.premultiplied)}; alpha flag ${yesNo(row.alphaFlag)} (alpha ${row.alpha}); key flag ${yesNo(row.keyFlag)} (key ${row.key}); glass ${yesNo(row.glass)}; region ${yesNo(row.region)}`,
    `(a) line as described: ${JSON.stringify(row.line)}`,
    `(b) frame target: ${yesNo(m.reasons.length === 0)}${m.reasons.length ? `; not applied because: ${m.reasons.join(', ')}` : ''}`,
    top.measured
      ? `(c) top side, 12 luminances from the outside (index 0 = y ${m.y0}, index 5 = y ${m.y0 + 5}) to the inside (index 11 = y ${m.y0 + 11}): [${top.profile.map((v) => Math.round(v)).join(', ')}]`
      : `(c) top side: no outside to read${m.y0 < 0 ? ` (the outside, y ${m.y0} to -1, lies beyond the picture)` : ' (null profile)'}`,
    top.measured
      ? `(c) sideReading: frame ${top.frame}, contrast ${top.contrast}, band ${top.band}; rows counted as frame: ${top.rows.map((i) => `index ${i} (y ${m.y0 + i})`).join(', ') || '-'} (${top.rowsAgree ? 'agrees with frame' : 'DIFFERS from frame'})`
      : '(c) sideReading: not measured',
    `(f) inside 6 device px of each side, luminance from the edge inward (the middle column or row): ${SIDES.map((s) => `${s} [${inside[s] ? inside[s].join(', ') : 'beyond the picture'}]`).join('; ')}`,
    ...crossing,
    `(e) judgement (window-tpluglistform-2-edge reads the same way): sharp ${yesNo(judged)}${judgedNote}; sides outside the standard (contrast ${EDGE_MIN_CONTRAST} or more, frame 2 or less, band 2 or less): ${measured.length < 2 ? 'not decided' : outside.join(', ') || 'none'}`,
    ...SIDES.map((s) => sideLine(s, sides[s])),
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
    lid: m.lid, row: m.row, reasons: m.reasons, rect: m.rect, dpr: m.dpr, judged: m.judged,
    sides: Object.fromEntries(SIDES.map((s) => [s, m.sides[s]])), inside: m.inside,
    crossers: m.crossers.map((x) => ({ lid: x.lid, cls: x.cls, order: x.order, x: x.x, y: x.y, w: x.w, h: x.h, samples: x.samples })),
  };
  return { ok: true, engineState: (await ctx.guest.state().catch(() => null))?.state ?? null, notes: notesOf(m), results };
}

export default defineScenario({
  id: 'visual/diag-tpluglistform-2-frame',
  covers: [],
  displays: ['4k-dpr1'],
  run,
});
