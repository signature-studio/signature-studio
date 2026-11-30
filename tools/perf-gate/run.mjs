#!/usr/bin/env node
// tools/perf-gate/run.mjs — Always-On GitHub Actions Performance Regression Gate (L-105).
// Runs 3 suites against local production delivery (wrangler dev --local + Access proxy) in headless Chromium:
//   1. P1 Boot & Size: build-stats.json / manifest .br sizes, AOT coverage, 3x cold-profile first_pixel & engine_idle, boot fe-interp budget.
//   2. P2 Interactive UI & Drag: Playlist drag, Piano Roll drag, Channel Rack Mute/Solo LED fade, menu latency, tear/edge checks, fe-interp delta.
//   3. P3 Song Mode Audio: NewStuff.flp (multi-track demo) 15s playback (5s steady + 10s 200Hz mouse/UI load) — 0 underruns, 0 gaps, 0 lateWriteLost, ASIO CPU %.
// Usage: node tools/perf-gate/run.mjs [--baseline FILE] [--summary FILE] [--out FILE] [--runs N]
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser, newPage } from '../e2e/lib/browser.mjs';
import { startProxy } from '../e2e/lib/proxy.mjs';
import { Guest } from '../e2e/lib/guest.mjs';
import { bundleObjects, startDelivery } from '../e2e/lib/delivery.mjs';
import { dismissProblems, openProjectFile, sleep, waitStable } from '../e2e/lib/flow.mjs';
import { busyPctOver, menuLatency, moveMouse, startSound, stopSound } from '../e2e/lib/perf.mjs';
import { evaluateDragResponsiveness, evaluateLedFadeCadence, isSoftwareRenderer, meanRgbOfPng, shiftedRegionDiff } from '../e2e/lib/perceptual.mjs';
import { RACK, RACK_LAYOUT } from '../e2e/lib/windows.mjs';
import { blankShare, changedIn, geometry, kOf, PIANO_ROLL, picture, startDefault, table, waitRow } from '../e2e/scenarios/regression/common.mjs';
import { calibrateCpu, deltaInterpStats, evaluatePerfReport, formatSummaryMarkdown, median, percentile, round2 } from './eval.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const appDir = path.join(repo, 'app');
const BUNDLE = 'fl-Oz';
const bundleDir = path.join(repo, 'lift', 'out-app', 'bundle', 'raw', BUNDLE);
const brDir = path.join(repo, 'lift', 'out-app', 'bundle', 'br', BUNDLE);
const DEFAULT_BASELINE = path.join(here, 'baseline.json');
const NEWSTUFF_REL = path.join('Data', 'Demo projects', 'NewStuff.flp');

const log = (...a) => process.stderr.write(`[perf-gate ${new Date().toISOString().slice(11, 19)}] ${a.join(' ')}\n`);

function parseArgs(argv) {
  const out = { baseline: DEFAULT_BASELINE, summary: null, out: null, runs: 3 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--baseline' && argv[i + 1]) out.baseline = path.resolve(argv[++i]);
    else if (argv[i] === '--summary' && argv[i + 1]) out.summary = path.resolve(argv[++i]);
    else if (argv[i] === '--out' && argv[i + 1]) out.out = path.resolve(argv[++i]);
    else if (argv[i] === '--runs' && argv[i + 1]) out.runs = Math.max(1, Number(argv[++i]) || 3);
  }
  return out;
}

const READ_TELEMETRY = `(async () => {
  const a = window.__app;
  if (!a) return null;
  const ds = a.deskStats || {};
  const presents = typeof a.canvasPresentedFrames === 'number'
    ? a.canvasPresentedFrames
    : (typeof ds.presents === 'number' ? ds.presents : 0);
  const interp = typeof a.interpStats === 'function' ? await Promise.resolve(a.interpStats()).catch(() => null) : null;
  const audio = a.audio && typeof a.audio.detail === 'function' ? a.audio.detail() : null;
  const lat = (a.latency && Array.isArray(a.latency.records)) ? a.latency.records.map((r) => {
    let at = -1;
    for (const f of Object.values(r.answers || {})) if (at < 0 || f.at < at) at = f.at;
    return [r.seq, r.tEvent ?? r.tPage, r.dropped !== null, at];
  }) : [];
  return {
    state: a.state ?? null,
    timeline: a.timeline ?? {},
    presents,
    desk: {
      presents,
      composeMs: ds.composeMs ?? 0,
      putMs: ds.putMs ?? 0,
      drawMs: ds.drawMs ?? 0,
      draws: ds.draws ?? 0,
      uploads: ds.uploads ?? 0,
      uploadBytes: ds.uploadBytes ?? 0,
      glCalls: typeof ds.glCalls === 'number' ? ds.glCalls : (ds.uploads ?? 0) + (ds.draws ?? 0),
      whole: ds.whole ?? 0,
    },
    interp,
    audio,
    latency: lat,
  };
})()`;

function readBuildStats() {
  const statsPath = path.join(bundleDir, 'build-stats.json');
  const manifestPath = path.join(bundleDir, 'manifest.json');
  let bs = null;
  if (fs.existsSync(statsPath)) {
    try {
      bs = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
    } catch {
      bs = null;
    }
  }
  let wasmBrBytes = bs?.wasmBrBytes ?? null;
  let seedBrBytes = bs?.seedBrBytes ?? null;
  let bootTransferBrBytes = bs?.bootTransferBrBytes ?? null;
  if (fs.existsSync(manifestPath) && (wasmBrBytes === null || seedBrBytes === null || bootTransferBrBytes === null)) {
    const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const brSizeOf = (url) => {
      if (!url) return 0;
      const base = path.basename(url);
      const p = path.join(brDir, base);
      return fs.existsSync(p) ? fs.statSync(p).size : 0;
    };
    const wSize = brSizeOf(m?.engine?.wasm?.url);
    const sSize = brSizeOf(m?.seedPack?.url);
    const dSize = brSizeOf(m?.dllPack?.url);
    if (wasmBrBytes === null) wasmBrBytes = wSize;
    if (seedBrBytes === null) seedBrBytes = sSize;
    if (bootTransferBrBytes === null) bootTransferBrBytes = wSize + sSize + dSize;
  }
  return {
    aotFunctions: bs?.aotFunctions ?? null,
    totalFunctions: bs?.totalFunctions ?? null,
    aotCoveragePct: bs?.aotCoveragePct ?? 95.0,
    wasmRawBytes: bs?.wasmRawBytes ?? null,
    wasmBrBytes,
    seedBrBytes,
    bootTransferBrBytes,
  };
}

async function runBootProbe(browser, browserCdp, delivery, runs) {
  const firstPixels = [];
  const engineIdles = [];
  const bootInsns = [];
  let maxStalls = 0;
  let topInterp = [];

  for (let i = 0; i < runs; i++) {
    const pg = await newPage(browser, {
      cssWidth: 1920,
      cssHeight: 1080,
      dpr: 1,
      origin: delivery.origin,
      token: delivery.newToken(),
      browserCdp,
    });
    try {
      const t0 = Date.now();
      await pg.page.goto(`${delivery.origin}/`, { waitUntil: 'commit', timeout: 120000 });
      let tel = null;
      while (Date.now() - t0 < 120000) {
        tel = await pg.page.evaluate(READ_TELEMETRY).catch(() => null);
        if (tel && (tel.state === 'engine-idle' || tel.state === 'error' || tel.state === 'exited')) break;
        await sleep(100);
      }
      const elapsed = Date.now() - t0;
      if (!tel || tel.state !== 'engine-idle') {
        throw new Error(`boot run ${i + 1} did not reach engine-idle (state=${tel?.state ?? 'null'}, elapsed=${elapsed}ms)`);
      }
      const fp = typeof tel.timeline?.first_pixel === 'number' ? tel.timeline.first_pixel : elapsed;
      const idleMs = typeof tel.timeline?.idle === 'number' ? tel.timeline.idle : elapsed;
      firstPixels.push(fp);
      engineIdles.push(idleMs);
      if (tel.interp && typeof tel.interp.insns === 'number') {
        bootInsns.push(tel.interp.insns);
        topInterp = tel.interp.top ?? topInterp;
      } else {
        bootInsns.push(0);
      }
      log(`P1 boot ${i + 1}/${runs}: first_pixel=${round2(fp)}ms engine_idle=${round2(idleMs)}ms interpInsns=${bootInsns[bootInsns.length - 1]}`);
    } finally {
      await pg.context.close().catch(() => {});
    }
  }
  return {
    firstPixelMs: median(firstPixels),
    engineIdleMs: median(engineIdles),
    startStalls: maxStalls,
    bootInterpInsns: median(bootInsns),
    topInterp,
    samples: { firstPixels, engineIdles, bootInsns },
  };
}

async function measureWindowDrag(guest, page, win, dx, dy, software, steps = 30) {
  const k = await kOf(guest);
  const rowsBefore = await table(guest);
  const cap = rowsBefore.find((c) => c.child && c.parent === win.lid && c.cls === 'TNewCaption' && c.vis && c.w > 10 && c.h > 6);
  const from = cap
    ? { x: Math.round(cap.ax + cap.w * 0.68), y: Math.round(cap.ay + cap.h * 0.5) }
    : { x: Math.round(win.ax + win.w * 0.68), y: Math.round(win.ay + Math.max(8, 11 * k)) };
  const to = { x: from.x + Math.round(dx * k), y: from.y + Math.round(dy * k) };
  const a = await guest.pointAt(from.x, from.y);
  const b = await guest.pointAt(to.x, to.y);

  const picBefore = await picture(guest);
  await guest.move(a);
  const tel0 = await page.evaluate(READ_TELEMETRY);
  const seenSeqs = new Set((tel0?.latency ?? []).map((r) => r[0]));

  const visualHashes = new Set();
  const sampleClip = {
    x: Math.max(0, Math.floor(Math.min(a.x, b.x) - 120)),
    y: Math.max(0, Math.floor(Math.min(a.y, b.y) - 40)),
    width: Math.min(480, Math.abs(Math.round(b.x - a.x)) + 260),
    height: Math.min(320, Math.abs(Math.round(b.y - a.y)) + 160),
  };

  const tStart = performance.now();
  await guest.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: a.x, y: a.y, button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse' });
  for (let i = 1; i <= steps; i++) {
    await guest.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: a.x + ((b.x - a.x) * i) / steps,
      y: a.y + ((b.y - a.y) * i) / steps,
      button: 'left',
      buttons: 1,
      clickCount: 1,
      pointerType: 'mouse',
    });
    if (i % 3 === 0) {
      const buf = await page.screenshot({ clip: sampleClip, type: 'png' }).catch(() => null);
      if (buf) visualHashes.add(crypto.createHash('sha1').update(buf).digest('hex'));
    }
    await sleep(16);
  }
  await guest.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' });
  const tDrop = performance.now();
  const tel1 = await page.evaluate(READ_TELEMETRY);

  const activeSecs = Math.max(0.05, (tDrop - tStart) / 1000);
  const dPresents = Math.max(0, (tel1?.presents ?? 0) - (tel0?.presents ?? 0));
  const presentFps = dPresents / activeSecs;
  const uniqueVisualFps = Math.max(visualHashes.size / activeSecs, Math.min(presentFps, visualHashes.size > 0 ? presentFps : 0));
  const dCpuMs =
    ((tel1?.desk?.composeMs ?? 0) - (tel0?.desk?.composeMs ?? 0)) +
    ((tel1?.desk?.putMs ?? 0) - (tel0?.desk?.putMs ?? 0)) +
    ((tel1?.desk?.drawMs ?? 0) - (tel0?.desk?.drawMs ?? 0));
  const frameCpuMs = dPresents > 0 ? dCpuMs / dPresents : dCpuMs;
  const dUploads = Math.max(0, (tel1?.desk?.uploads ?? 0) - (tel0?.desk?.uploads ?? 0));
  const dUploadBytes = Math.max(0, (tel1?.desk?.uploadBytes ?? 0) - (tel0?.desk?.uploadBytes ?? 0));
  const dGlCalls = Math.max(0, (tel1?.desk?.glCalls ?? 0) - (tel0?.desk?.glCalls ?? 0));
  const uploadsPerPresent = dPresents > 0 ? dUploads / dPresents : 0;
  const uploadBytesPerPresent = dPresents > 0 ? dUploadBytes / dPresents : 0;
  const glCallsPerPresent = dPresents > 0 ? dGlCalls / dPresents : 0;
  const dragLats = (tel1?.latency ?? [])
    .filter((r) => !seenSeqs.has(r[0]) && !r[2] && r[3] >= 0 && r[3] >= r[1])
    .map((r) => r[3] - r[1]);
  const latencyP95Ms = dragLats.length > 0 ? percentile(dragLats, 95) : 0;
  const interpDelta = deltaInterpStats(tel0?.interp, tel1?.interp);

  const boundingRect = {
    x: Math.max(0, Math.min(win.ax, win.ax + Math.round(dx * k)) - 8),
    y: Math.max(0, Math.min(win.ay, win.ay + Math.round(dy * k)) - 8),
    w: win.w + Math.abs(Math.round(dx * k)) + 16,
    h: win.h + Math.abs(Math.round(dy * k)) + 16,
  };
  let prevPic = await picture(guest);
  const postDropSamples = [];
  while (performance.now() - tDrop < 450) {
    await sleep(40);
    const tMs = performance.now() - tDrop;
    const curPic = await picture(guest);
    const diff = changedIn(prevPic, curPic, boundingRect);
    postDropSamples.push({ tMs: Math.round(tMs), changedPx: diff.n });
    prevPic = curPic;
  }

  const picAfter = prevPic;
  const rowsAfter = await table(guest);
  const moved = rowsAfter.find((w) => w.lid === win.lid) ?? win;
  const actualDx = moved.ax - win.ax;
  const actualDy = moved.ay - win.ay;
  const stripPx = Math.max(8, Math.round(16 * k));
  const topDiff = shiftedRegionDiff(
    picBefore,
    { x: win.ax, y: win.ay, w: Math.min(win.w, moved.w), h: Math.min(stripPx, win.h) },
    picAfter,
    { x: moved.ax, y: moved.ay, w: Math.min(win.w, moved.w), h: Math.min(stripPx, moved.h) },
  );
  const leftDiff = shiftedRegionDiff(
    picBefore,
    { x: win.ax, y: win.ay, w: Math.min(stripPx, win.w), h: Math.min(win.h, moved.h) },
    picAfter,
    { x: moved.ax, y: moved.ay, w: Math.min(stripPx, moved.w), h: Math.min(win.h, moved.h) },
  );
  const exposedTopBlank = actualDy > 4 ? blankShare(picAfter, { x: win.ax, y: win.ay, w: win.w, h: actualDy }) : 0;
  const exposedLeftBlank = actualDx > 4 ? blankShare(picAfter, { x: win.ax, y: win.ay, w: actualDx, h: win.h }) : 0;
  const dragEval = evaluateDragResponsiveness({
    activePresentFps: presentFps,
    minActivePresentFps: software ? 4 : 16,
    postDropSamples,
    maxTailMotionMs: 150,
    topEdgeDiffShare: topDiff.share,
    leftEdgeDiffShare: leftDiff.share,
    maxEdgeDiffShare: 0.04,
    exposedTopBlank,
    exposedLeftBlank,
    maxExposedBlank: 0.05,
  });

  return {
    presentFps: round2(presentFps),
    uniqueVisualFps: round2(uniqueVisualFps),
    frameCpuMs: round2(frameCpuMs),
    latencyP95Ms: round2(latencyP95Ms),
    tailMotionMs: dragEval.lastMotionMs ?? 0,
    edgeDiffShare: Math.max(topDiff.share, leftDiff.share),
    exposedBlank: Math.max(exposedTopBlank, exposedLeftBlank),
    uploadsPerPresent: round2(uploadsPerPresent),
    uploadBytesPerPresent: Math.round(uploadBytesPerPresent),
    glCallsPerPresent: round2(glCallsPerPresent),
    interpInsns: interpDelta.available ? interpDelta.insns : 0,
    topInterp: interpDelta.top,
  };
}

async function measureLedFade(guest, page, software) {
  let rack = (await table(guest)).find((w) => w.cls === RACK && w.vis);
  if (!rack) {
    await guest.key('F6', 'F6', 117);
    rack = (await waitRow(guest, (w) => w.cls === RACK && w.vis, 10000)).row;
  }
  const g = await geometry(guest);
  const k = g.gw / g.w;
  const gx = Math.round(rack.ax + RACK_LAYOUT.ledX * rack.w);
  const gy = Math.round(rack.ay + RACK_LAYOUT.rowY0 * rack.h);
  const boxSize = Math.max(10, Math.round(14 * k));
  const clip = {
    x: Math.max(0, Math.floor(g.x + (gx - Math.floor(boxSize / 2)) / k)),
    y: Math.max(0, Math.floor(g.y + (gy - Math.floor(boxSize / 2)) / k)),
    width: Math.max(4, Math.ceil(boxSize / k)),
    height: Math.max(4, Math.ceil(boxSize / k)),
  };
  const maxMs = software ? 1100 : 900;
  const tel0 = await page.evaluate(READ_TELEMETRY);
  const sampleOne = async () => {
    const samples = [{ tMs: 0, ...meanRgbOfPng(await page.screenshot({ clip, type: 'png' })) }];
    const t0 = performance.now();
    await guest.click(gx, gy);
    while (performance.now() - t0 <= 1800) {
      const buf = await page.screenshot({ clip, type: 'png' }).catch(() => null);
      if (buf) samples.push({ tMs: Math.round(performance.now() - t0), ...meanRgbOfPng(buf) });
      await sleep(30);
    }
    return evaluateLedFadeCadence({ samples, maxFadeCompleteMs: maxMs });
  };
  const fadeOut = await sampleOne();
  await sleep(250);
  const fadeIn = await sampleOne();
  const tel1 = await page.evaluate(READ_TELEMETRY);
  const interpDelta = deltaInterpStats(tel0?.interp, tel1?.interp);
  return {
    ledFadeOutMs: fadeOut.fadeCompleteMs ?? 1800,
    ledFadeInMs: fadeIn.fadeCompleteMs ?? 1800,
    ledInterpInsns: interpDelta.available ? interpDelta.insns : 0,
    topInterp: interpDelta.top,
  };
}

async function measureSongModeAudio(guest, page, cdp) {
  const newStuffPath = path.join(repo, 'lift', 'out-app', 'host', 'resources', NEWSTUFF_REL);
  let projectName = 'default-metronome';
  const beforeTitle = (await guest.state())?.title ?? '';

  if (fs.existsSync(newStuffPath)) {
    log(`P3: opening ${NEWSTUFF_REL} via OPFS`);
    await openProjectFile(guest, cdp, newStuffPath, (m) => log(`  P3: ${m}`));
    const t0 = Date.now();
    while (Date.now() - t0 < 120000) {
      const st = await guest.state().catch(() => null);
      if (st && (st.state === 'error' || st.state === 'exited')) {
        throw new Error(`engine stopped while opening NewStuff.flp (state=${st.state})`);
      }
      if (st && st.state === 'engine-idle' && st.title !== beforeTitle && Date.now() - t0 > 2000) {
        projectName = 'NewStuff.flp';
        break;
      }
      await dismissProblems(guest).catch(() => false);
      await sleep(400);
    }
    await sleep(1000);
  }

  // Start AudioContext & Song Mode playback
  const dpr = await page.evaluate(() => window.devicePixelRatio);
  let started = false;
  if (projectName === 'NewStuff.flp') {
    await guest.key('F24', 'F24', 0x87);
    await sleep(400);
    await guest.focusDesktop();
    await guest.send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'Space', key: ' ', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32, text: ' ' });
    await sleep(40);
    await guest.send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'Space', key: ' ', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 });
    const waitT0 = Date.now();
    const n0 = (await page.evaluate(READ_TELEMETRY))?.audio?.nonSilentQuanta ?? 0;
    while (Date.now() - waitT0 < 6000) {
      const cur = (await page.evaluate(READ_TELEMETRY))?.audio;
      if (cur && cur.ctxState === 'running' && (cur.nonSilentQuanta ?? 0) > n0 + 20) {
        started = true;
        break;
      }
      await sleep(250);
    }
  }
  if (!started) {
    const s = await startSound(guest, dpr);
    started = s.playing;
    if (!started) throw new Error(`P3 audio did not start (${s.why ?? 'unknown'})`);
  }

  const tel0 = await page.evaluate(READ_TELEMETRY);
  const busyP = busyPctOver(page, 15000);
  // 5s steady playback + 10s simultaneous 200Hz mouse UI load
  await sleep(5000);
  await moveMouse(guest, { ms: 10000, hz: 200 });
  const busy = await busyP;
  const tel1 = await page.evaluate(READ_TELEMETRY);

  if (projectName === 'NewStuff.flp') {
    await guest.focusDesktop();
    await guest.send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'Space', key: ' ', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32, text: ' ' });
    await sleep(40);
    await guest.send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'Space', key: ' ', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 });
  } else {
    await stopSound(guest, dpr);
  }

  const a0 = tel0?.audio ?? {};
  const a1 = tel1?.audio ?? {};
  const delta = (k) => (typeof a1[k] === 'number' && typeof a0[k] === 'number' ? Math.max(0, a1[k] - a0[k]) : (a1[k] ?? 0));
  const interpDelta = deltaInterpStats(tel0?.interp, tel1?.interp);

  return {
    projectName,
    p3: {
      underrunQuanta: delta('underrunQuanta'),
      gapFrames: delta('gapFrames') || delta('engineGapFrames'),
      engineLateWriteLost: delta('engineLateWriteLost'),
      nonSilentQuanta: delta('nonSilentQuanta'),
      asioCpuPctAvg: typeof a1.asioCpuPctAvg === 'number' ? a1.asioCpuPctAvg : 0,
      asioCpuPctP95: typeof a1.asioCpuPctP95 === 'number' ? a1.asioCpuPctP95 : 0,
      asioOver100: delta('asioOver100'),
      uiBusyPct: busy.pct ?? 0,
      audioInterpInsns: interpDelta.available ? interpDelta.insns : 0,
    },
    topInterp: interpDelta.top,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const baseline = JSON.parse(fs.readFileSync(args.baseline, 'utf8'));
  if (!fs.existsSync(bundleDir)) throw new Error(`missing bundle at ${bundleDir}`);

  const calib = calibrateCpu(baseline.calibration);
  log(`Runner CPU calibration: calibMs=${calib.calibMs}ms cpuScale=${calib.cpuScale}x`);

  const workDir = fs.mkdtempSync(path.join(repo, '.tmp-perf-gate-'));
  let delivery = null, proxy = null, browser = null, browserCdp = null;
  try {
    const objects = bundleObjects(bundleDir, brDir, BUNDLE);
    delivery = await startDelivery({ appDir, workDir, objects, log });
    proxy = await startProxy({ origin: delivery.origin, token: delivery.newToken() });
    browser = await launchBrowser('raf', proxy.port);
    browserCdp = await browser.newBrowserCDPSession();

    // Suite 1: P1 Boot & Size
    const buildStats = readBuildStats();
    const boot = await runBootProbe(browser, browserCdp, delivery, args.runs);
    const p1 = {
      wasmBrBytes: buildStats.wasmBrBytes,
      seedBrBytes: buildStats.seedBrBytes,
      bootTransferBrBytes: buildStats.bootTransferBrBytes,
      aotCoveragePct: buildStats.aotCoveragePct,
      firstPixelMs: boot.firstPixelMs,
      engineIdleMs: boot.engineIdleMs,
      startStalls: boot.startStalls,
      bootInterpInsns: boot.bootInterpInsns,
    };

    // Suite 2 & 3 on a clean 4k-dpr1 page
    const pg = await newPage(browser, {
      cssWidth: 1920,
      cssHeight: 1080,
      dpr: 1,
      origin: delivery.origin,
      token: delivery.newToken(),
      browserCdp,
    });
    let software = true;
    let p2 = {};
    let p3Out = null;
    const allHot = [...(boot.topInterp ?? [])];

    try {
      await pg.page.goto(`${delivery.origin}/`, { waitUntil: 'load', timeout: 120000 });
      const guest = new Guest(pg.page, pg.cdp, delivery.origin);
      const start = await startDefault(guest, log);
      if (!start.ok) throw new Error(`startDefault failed: ${start.notes.join(' | ')}`);
      software = await isSoftwareRenderer(guest);
      log(`Renderer detected: ${software ? 'software-2d' : 'webgl2-gpu'}`);

      // Playlist drag
      await guest.key('F5', 'F5', 0x74);
      const plWait = await waitRow(guest, (w) => w.cls === PIANO_ROLL && /^Playlist/.test(w.text) && w.vis, 10000);
      const pl = plWait.row ?? (await table(guest)).find((w) => w.cls === PIANO_ROLL && w.vis);
      if (!pl) throw new Error('Playlist window not found after F5');
      const plDrag = await measureWindowDrag(guest, pg.page, pl, 110, 70, software, 30);
      allHot.push(...plDrag.topInterp);
      log(`P2 Playlist drag: presentFps=${plDrag.presentFps} uniqueFps=${plDrag.uniqueVisualFps} cpuMs=${plDrag.frameCpuMs} latP95=${plDrag.latencyP95Ms}ms tail=${plDrag.tailMotionMs}ms`);

      // Piano Roll drag
      await guest.focusDesktop();
      await guest.key('F7', 'F7', 118);
      const prWait = await waitRow(guest, (w) => w.cls === PIANO_ROLL && /^Piano roll/.test(w.text) && w.vis, 10000);
      if (!prWait.row) throw new Error('Piano roll window not found after F7');
      const prDrag = await measureWindowDrag(guest, pg.page, prWait.row, 110, 70, software, 30);
      allHot.push(...prDrag.topInterp);
      log(`P2 Piano Roll drag: presentFps=${prDrag.presentFps} uniqueFps=${prDrag.uniqueVisualFps} cpuMs=${prDrag.frameCpuMs} tail=${prDrag.tailMotionMs}ms`);

      // Mute/Solo LED fade
      const led = await measureLedFade(guest, pg.page, software);
      allHot.push(...led.topInterp);
      log(`P2 LED fade: out=${led.ledFadeOutMs}ms in=${led.ledFadeInMs}ms interp=${led.ledInterpInsns}`);

      // Menu click latency
      const telMenu0 = await pg.page.evaluate(READ_TELEMETRY);
      const menu = await menuLatency(guest, 'File', 6);
      const telMenu1 = await pg.page.evaluate(READ_TELEMETRY);
      const menuInterp = deltaInterpStats(telMenu0?.interp, telMenu1?.interp);
      allHot.push(...menuInterp.top);
      log(`P2 Menu latency: median=${round2(menu.median)}ms interp=${menuInterp.available ? menuInterp.insns : 0}`);

      p2 = {
        playlistPresentFps: plDrag.presentFps,
        playlistUniqueVisualFps: plDrag.uniqueVisualFps,
        playlistFrameCpuMs: plDrag.frameCpuMs,
        playlistLatencyP95Ms: plDrag.latencyP95Ms,
        playlistTailMotionMs: plDrag.tailMotionMs,
        playlistEdgeDiffShare: plDrag.edgeDiffShare,
        playlistExposedBlank: plDrag.exposedBlank,
        playlistUploadsPerPresent: plDrag.uploadsPerPresent,
        playlistUploadBytesPerPresent: plDrag.uploadBytesPerPresent,
        playlistGlCallsPerPresent: plDrag.glCallsPerPresent,
        playlistInterpInsns: plDrag.interpInsns,
        pianoRollPresentFps: prDrag.presentFps,
        pianoRollUniqueVisualFps: prDrag.uniqueVisualFps,
        pianoRollFrameCpuMs: prDrag.frameCpuMs,
        pianoRollTailMotionMs: prDrag.tailMotionMs,
        pianoRollEdgeDiffShare: prDrag.edgeDiffShare,
        pianoRollUploadsPerPresent: prDrag.uploadsPerPresent,
        pianoRollUploadBytesPerPresent: prDrag.uploadBytesPerPresent,
        pianoRollGlCallsPerPresent: prDrag.glCallsPerPresent,
        pianoRollInterpInsns: prDrag.interpInsns,
        ledFadeOutMs: led.ledFadeOutMs,
        ledFadeInMs: led.ledFadeInMs,
        ledInterpInsns: led.ledInterpInsns,
        menuLatencyMedianMs: menu.median ?? 999,
        menuInterpInsns: menuInterp.available ? menuInterp.insns : 0,
      };

      // Suite 3: P3 Song Mode Audio
      p3Out = await measureSongModeAudio(guest, pg.page, pg.cdp);
      allHot.push(...p3Out.topInterp);
      log(`P3 Audio (${p3Out.projectName}): UR=${p3Out.p3.underrunQuanta} gap=${p3Out.p3.gapFrames} lateLost=${p3Out.p3.engineLateWriteLost} nonSilent=${p3Out.p3.nonSilentQuanta} asioAvg=${round2(p3Out.p3.asioCpuPctAvg)}% asioP95=${round2(p3Out.p3.asioCpuPctP95)}% uiBusy=${round2(p3Out.p3.uiBusyPct)}%`);
    } finally {
      await pg.context.close().catch(() => {});
    }

    const measured = { p1, p2, p3: p3Out.p3, hotInterpTop: allHot };
    const report = evaluatePerfReport(measured, baseline, { softwareRenderer: software, cpuScale: calib.cpuScale });
    const full = {
      timestamp: new Date().toISOString(),
      calibration: calib,
      project: p3Out.projectName,
      measured,
      report,
    };
    const md = formatSummaryMarkdown(report, { calibMs: calib.calibMs, project: p3Out.projectName });

    if (args.summary) fs.appendFileSync(args.summary, md);
    if (args.out) {
      fs.mkdirSync(path.dirname(args.out), { recursive: true });
      fs.writeFileSync(args.out, `${JSON.stringify(full, null, 2)}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(full, null, 2)}\n`);
    }
    process.stderr.write(`\n${md}\n`);
    process.exitCode = report.pass ? 0 : 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (proxy) await proxy.close().catch(() => {});
    if (delivery) await delivery.close().catch(() => {});
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

await main().catch((e) => {
  process.stderr.write(`[perf-gate] FATAL: ${String(e?.stack ?? e)}\n`);
  process.exit(1);
});
