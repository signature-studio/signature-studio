// page/startup-splash-fps (Issue #1548): how the picture the start draws (the native splash, up to the first idle) reaches the canvas. The judgement is that no picture FL drew is lost:
// the presents (the picture shown: window.__app.deskStats.presents, the render Worker's report, at most every 100 ms) from the first picture to the first idle are at least 80 % of the composes that
// changed the picture (the engine's count, details.start_counts.changes). The rates (median, least window) are only recorded: FL draws the splash a few dozen times in the start, so a rate is not a target.
// Also recorded: the writes to the windows' surfaces (FL's drawings, the same whether or not a pixel changed), the first writes' sites (the window procedure, the message, the API and the guest's
// return address, details.start_counts.sites), and the virtual clock's advance against the wall clock's from the engine's start.
import { defineScenario } from '../../lib/scenario.mjs';
import { sleep } from '../../lib/flow.mjs';

const START_LIMIT_MS = 180000;
const WINDOW_MS = 1000;
const MIN_WINDOWS = 3;
/** the presents to the first idle, as a share of the composes that changed the picture (the judgement) */
const PRESENTED_SHARE = 0.8;
/** the virtual clock's start, in ms (ss_sys.h SS_CLOCK_START_MS) and its ticks per ms (SS_TICKS_PER_MS): the first idle's `now` is in ticks since the boot */
const CLOCK_START_MS = 3600000;
const TICKS_PER_MS = 10000;

// the page's recorder: at each animation frame, the page's clock and the engine's count of presents (null until the render Worker has reported one)
const RECORDER = `(() => {
  if (window.__splashRec) return true;
  const rec = (window.__splashRec = []);
  const loop = () => {
    if (window.__splashRecStop) return;
    const s = window.__app ? window.__app.deskStats : null;
    rec.push([performance.now(), s && typeof s.presents === 'number' ? s.presents : null]);
    requestAnimationFrame(loop);
  };
  loop();
  return true;
})()`;

const VIEW = `(() => { const a = window.__app ?? null; return a ? { state: a.state, idle: typeof a.timeline.idle === 'number' } : null; })()`;

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** the presents at time `t` (ms on the page's clock): the last sample at or before `t` that has a count */
function presentsAt(rec, t) {
  let v = null;
  for (const [rt, rp] of rec) {
    if (rt > t) break;
    if (rp !== null) v = rp;
  }
  return v;
}

/** the presents of each one-second window from `t0` to `t1` (ms on the page's clock): the count at the window's end less the count at its start, over its length. `rec`: [t, presents] samples */
function splashWindows(rec, t0, t1) {
  const out = [];
  for (let a = t0; a + WINDOW_MS <= t1; a += WINDOW_MS) {
    const pa = presentsAt(rec, a), pb = presentsAt(rec, a + WINDOW_MS);
    out.push(pa === null || pb === null ? null : (pb - pa) / (WINDOW_MS / 1000));
  }
  return out;
}

export default defineScenario({
  id: 'page/startup-splash-fps',
  covers: ['page/start/splash-presents'],
  displays: ['4k-dpr1', '4k-dpr2', '4k-random'],
  async run({ page, origin, log }) {
    const notes = [];
    const target = `${origin}/`;
    if (typeof page.url === 'function' && page.url() === target) {
      await page.reload({ waitUntil: 'commit', timeout: 120000 });
    } else {
      await page.goto(target, { waitUntil: 'commit', timeout: 120000 });
    }
    for (let i = 0; i < 100; i++) { if (await page.evaluate(RECORDER).catch(() => false)) break; await sleep(10); }
    const t0 = Date.now();
    let last = null;
    while (Date.now() - t0 < START_LIMIT_MS) {
      const v = await page.evaluate(VIEW).catch(() => null);
      if (v) last = v;
      if (v && (v.idle || v.state === 'error' || v.state === 'exited')) break;
      await sleep(200);
    }
    await page.evaluate('window.__splashRecStop = true').catch(() => null);
    const rec = (await page.evaluate('window.__splashRec ?? []').catch(() => [])) ?? [];
    const tl = (await page.evaluate('window.__app ? window.__app.timeline : {}').catch(() => ({}))) ?? {};
    const idles = (await page.evaluate('window.__app ? window.__app.idles.slice(0, 3) : []').catch(() => [])) ?? [];
    const timeOrigin = await page.evaluate('performance.timeOrigin').catch(() => null);
    const engineState = last ? last.state : null;
    const firstPixel = typeof tl.first_pixel === 'number' ? tl.first_pixel : null;
    const idle = typeof tl.idle === 'number' ? tl.idle : null;
    const engineStart = typeof tl.engine_start === 'number' ? tl.engine_start : null;
    const span = firstPixel !== null && idle !== null ? idle - firstPixel : 0;
    const perWindow = firstPixel !== null && idle !== null ? splashWindows(rec, firstPixel, idle) : [];
    const valid = perWindow.filter((x) => x !== null);
    const windows = perWindow.length;
    const windowSeconds = windows * (WINDOW_MS / 1000);
    const medianFps = valid.length > 0 ? Math.round(median(valid) * 10) / 10 : null;
    const min = valid.length > 0 ? Math.round(Math.min(...valid) * 10) / 10 : null;
    const presented = idle !== null ? presentsAt(rec, idle) : null;
    const counts = (await page.evaluate('window.__app ? window.__app.details.start_counts ?? null : null').catch(() => null)) ?? null;
    const idleDetail = (await page.evaluate('window.__app ? window.__app.details.idle ?? null : null').catch(() => null)) ?? null;
    const hostAtIdle = idleDetail && idleDetail.hostFiles ? idleDetail.hostFiles : null;
    const changes = counts && typeof counts.changes === 'number' ? counts.changes : null;
    const writes = counts && typeof counts.writes === 'number' ? counts.writes : null;
    const sites = counts && Array.isArray(counts.sites) ? counts.sites : null;
    const first = idles[0] ?? null;
    const virtualMs = first ? first.now / TICKS_PER_MS - CLOCK_START_MS : null;
    const wallMs = first && typeof timeOrigin === 'number' && engineStart !== null ? first.at - timeOrigin - engineStart : null;
    const ratio = virtualMs !== null && wallMs !== null && wallMs > 0 ? virtualMs / wallMs : null;
    const share = presented !== null && changes !== null && changes > 0 ? presented / changes : null;
    notes.push(`windows ${windows} (${windowSeconds} s; span ${Math.round(span)} ms from the first picture ${firstPixel === null ? 'none' : Math.round(firstPixel)} to the idle ${idle === null ? 'none' : Math.round(idle)}); presents per window: ${JSON.stringify(perWindow.map((x) => (x === null ? null : Math.round(x * 10) / 10)))}`);
    notes.push(`host file calls before the first idle: ${hostAtIdle ? `${Math.round(hostAtIdle.callMs)} ms in ${hostAtIdle.reads} reads (${hostAtIdle.bytes} bytes)` : 'none'}; start counts: ${counts ? JSON.stringify({ ...counts, sites: undefined }) : 'none'}`);
    notes.push(`presented ${presented === null ? 'none' : presented} of ${changes === null ? 'none' : changes} changed composes (share ${share === null ? 'none' : share.toFixed(3)}; writes ${writes === null ? 'none' : writes}); first writes' sites: ${sites ? JSON.stringify(sites) : 'none'}`);
    notes.push(`median ${medianFps} /s, min ${min} /s; virtual ${virtualMs === null ? 'none' : Math.round(virtualMs)} ms vs wall ${wallMs === null ? 'none' : Math.round(wallMs)} ms from the engine's start: ratio ${ratio === null ? 'none' : ratio.toFixed(3)}; DwmFlush calls by the first idle ${first && first.dwm !== null ? first.dwm : 'none'}`);
    const ok = engineState === 'engine-idle' && idle !== null && windows >= MIN_WINDOWS && changes !== null && changes > 0 && presented !== null && presented >= PRESENTED_SHARE * changes;
    log(`splash presents: ${presented === null ? 'none' : presented} of ${changes === null ? 'none' : changes} changed composes (share ${share === null ? 'none' : share.toFixed(3)}); median ${medianFps} /s, min ${min} /s over ${windows} windows; ratio ${ratio === null ? 'none' : ratio.toFixed(3)}`);
    return {
      ok,
      engineState,
      notes,
      results: {
        presented,
        changes,
        writes,
        presentedShare: share === null ? null : Math.round(share * 1000) / 1000,
        median: medianFps,
        min,
        windows,
        windowSeconds,
        perWindow: perWindow.map((x) => (x === null ? null : Math.round(x * 10) / 10)),
        spanMs: Math.round(span),
        timeline: { engine_start: engineStart, first_pixel: firstPixel, idle },
        firstIdle: first ? { now: first.now, at: first.at, dwm: first.dwm } : null,
        virtualMs: virtualMs === null ? null : Math.round(virtualMs),
        wallMs: wallMs === null ? null : Math.round(wallMs),
        ratio: ratio === null ? null : Math.round(ratio * 1000) / 1000,
        samples: rec.length,
        startCounts: counts ? { ...counts, sites: undefined } : null,
        sites,
        hostFilesAtIdle: hostAtIdle ? { callMs: Math.round(hostAtIdle.callMs), reads: hostAtIdle.reads, bytes: hostAtIdle.bytes, opens: hostAtIdle.opens } : null,
      },
    };
  },
});
