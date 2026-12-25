#!/usr/bin/env node
// tools/perf-gate/run.mjs — Always-On GitHub Actions Performance Regression Gate (L-105).
// Runs 3 suites against local production delivery (wrangler dev --local + Access proxy) in headless Chromium:
//   1. P1 Boot & Size: build-stats.json / manifest .br sizes, AOT coverage, 3x cold-profile first_pixel & engine_idle, boot ss-interp budget, engine wasm memory (engineMemoryBytes),
//      peak browser resident memory over the run (rssMb, VmRSS of the single disk-backed Chromium tree) and peak live OS pthread workers (osWorkerCount, Issue #1819).
//   2. P2 Interactive UI & Drag: Playlist drag, Piano Roll drag, Channel Rack Mute/Solo LED fade, menu latency, tear/edge checks, ss-interp delta.
//   3. P3 Real-Time Audio: Basic 808 with limiter 4-channel drum beat (Kick/Clap/Hat/Snare + Limiter) 15s playback (5s steady + 10s 200Hz mouse/UI load) — 0 underruns, 0 gaps, 0 skipped, 0 lateWriteLost, ASIO CPU %.
// Usage: node tools/perf-gate/run.mjs [--baseline FILE] [--summary FILE] [--out FILE] [--runs N]
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserArgs, createProfileDir, grantPersistentStorage, loadChromium } from '../e2e/lib/browser.mjs';
import { startProxy } from '../e2e/lib/proxy.mjs';
import { Guest } from '../e2e/lib/guest.mjs';
import { bundleObjects, startDelivery } from '../e2e/lib/delivery.mjs';
import { sleep } from '../e2e/lib/flow.mjs';
import { busyPctOver, menuLatency, moveMouse } from '../e2e/lib/perf.mjs';
import { snap, space } from '../e2e/lib/audio.mjs';
import { evaluateDragResponsiveness, evaluateLedFadeCadence, isSoftwareRenderer, meanRgbOfPng, shiftedRegionDiff } from '../e2e/lib/perceptual.mjs';
import { RACK, RACK_LAYOUT, rackPoint } from '../e2e/lib/windows.mjs';
import { blankShare, changedIn, geometry, kOf, PIANO_ROLL, picture, startDefault, table, waitRow } from '../e2e/scenarios/regression/common.mjs';
import {
  chromiumProcessType,
  listProcessTree,
  parseSmapsRollup,
  summarizeSamples,
} from '../../app/scripts/lib/chromium-rss.mjs';
import { BOOT_FINAL_LIMIT_MS, BOOT_STALL_LIMIT_MS, BOOT_START_TRIES, calibrateCpu, classifyBootAttempt, countOsPthreadWorkers, counterDelta, deltaInterpStats, evaluatePerfReport, extractAudioMetrics, extractBootMetrics, extractBuildStatsMetrics, extractDragMetrics, finiteNum, formatBootTimeoutDiagnostic, formatSummaryMarkdown, parseVmRssKiB, READ_TELEMETRY, round2, runBootAttempts, sumRssMb } from './eval.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const appDir = path.join(repo, 'app');
const BUNDLE = 'ss-Oz';
const bundleDir = path.join(repo, 'lift', 'out-app', 'bundle', 'raw', BUNDLE);
const brDir = path.join(repo, 'lift', 'out-app', 'bundle', 'br', BUNDLE);
const DEFAULT_BASELINE = path.join(here, 'baseline.json');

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
  let manifestSizes = null;
  if (fs.existsSync(manifestPath)) {
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const brSizeOf = (url) => {
        if (!url) return null;
        const base = path.basename(url);
        const p = path.join(brDir, base);
        return fs.existsSync(p) ? fs.statSync(p).size : null;
      };
      manifestSizes = {
        wasmBrBytes: brSizeOf(m?.engine?.wasm?.url),
        seedBrBytes: brSizeOf(m?.seedPack?.url),
        dllBrBytes: brSizeOf(m?.dllPack?.url),
      };
    } catch {
      manifestSizes = null;
    }
  }
  return extractBuildStatsMetrics(bs, manifestSizes);
}

const OPFS_CLEAR_RETRIES = 5;
const OPFS_CLEAR_RETRY_DELAY_MS = 100;
const OPFS_CLEAR_MAX_RESIDUAL_BYTES = 1024 * 1024;

function readFileSystemsUsageBytes(quotaInfo) {
  if (!quotaInfo || typeof quotaInfo !== 'object') return 0;
  if (Array.isArray(quotaInfo.usageBreakdown)) {
    const fsEntry = quotaInfo.usageBreakdown.find((e) => e?.storageType === 'file_systems');
    if (fsEntry && typeof fsEntry.usage === 'number' && Number.isFinite(fsEntry.usage)) {
      return fsEntry.usage;
    }
    return 0;
  }
  return typeof quotaInfo.usage === 'number' && Number.isFinite(quotaInfo.usage) ? quotaInfo.usage : 0;
}

/**
 * Clears all origin storage (including disk-backed OPFS file_systems, CacheStorage, IndexedDB, localStorage, cookies)
 * and browser HTTP cache on the shared persistent context so each perf-gate phase/boot starts completely cold.
 * Retries briefly if a just-closed tab's worker is still releasing OPFS sync handles, and fails closed if >1 MiB remains.
 */
export async function clearOriginState(
  browserCdp,
  origin,
  { maxRetries = OPFS_CLEAR_RETRIES, retryDelayMs = OPFS_CLEAR_RETRY_DELAY_MS } = {},
) {
  let fsUsage = 0;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    await browserCdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
    await browserCdp.send('Network.clearBrowserCache');
    await browserCdp.send('Network.clearBrowserCookies');
    const quota = await browserCdp.send('Storage.getUsageAndQuota', { origin });
    fsUsage = readFileSystemsUsageBytes(quota);
    if (fsUsage === 0) return { cleared: true, fileSystemsBytes: 0, attempts: attempt };
    if (attempt < maxRetries) await sleep(retryDelayMs);
  }
  if (fsUsage > OPFS_CLEAR_MAX_RESIDUAL_BYTES) {
    throw new Error(`OPFS not cleared for ${origin} after ${maxRetries} attempts (file_systems=${fsUsage} B)`);
  }
  log(`clearOriginState: residual OPFS metadata ${fsUsage} B for ${origin} after ${maxRetries} attempts`);
  return { cleared: true, fileSystemsBytes: fsUsage, attempts: maxRetries };
}

/**
 * Launches perf-gate's single-browser topology backed by one throwaway in-repo disk profile
 * (chromium.launchPersistentContext) so OPFS writes hit real disk rather than Chromium's incognito
 * RAM-disk (ObfuscatedFileUtilMemoryDelegate), while preserving one shared Chromium root process,
 * warm GPU process, and persistent browser-level CDP session (pinned to tools/perf-gate/baseline.json).
 */
export async function launchPerfBrowser(
  clock = 'raf',
  proxyPort,
  {
    cssWidth = 1920,
    cssHeight = 1080,
    dpr = 1,
    origin = null,
    token = null,
    chromium: chromiumOverride = null,
    repoDir = repo,
    rmDir = (dir) => fs.rmSync(dir, { recursive: true, force: true }),
  } = {},
) {
  const chromium = await loadChromium(chromiumOverride);
  const profileDir = createProfileDir(repoDir);
  const launchOpts = {
    headless: true,
    args: browserArgs(clock, proxyPort),
    viewport: { width: cssWidth, height: cssHeight },
    deviceScaleFactor: dpr,
    screen: { width: cssWidth, height: cssHeight },
  };
  if (token) launchOpts.extraHTTPHeaders = { 'Cf-Access-Jwt-Assertion': token };

  let context = null;
  let profileRemoved = false;
  const removeProfile = () => {
    if (profileRemoved) return;
    try {
      rmDir(profileDir);
      profileRemoved = true;
    } catch {
      /* retried on close() once Chromium releases profile file locks */
    }
  };
  try {
    context = await chromium.launchPersistentContext(profileDir, launchOpts);
    if (typeof context.once === 'function') {
      context.once('close', removeProfile);
    }
    const existingPages = typeof context.pages === 'function' ? context.pages() : [];
    const controlPage = existingPages[0] ?? await context.newPage();
    // Anchor persistent CDP session on controlPage (kept on about:blank and never detached) so
    // Browser.setPermission, Target.getTargets, Storage.clearDataForOrigin, and Network.clearBrowserCache
    // stay live across all phase tabs without depending on context.browser() (null for persistent contexts).
    const browserCdp = await context.newCDPSession(controlPage);
    const { targetInfo } = await browserCdp.send('Target.getTargetInfo');
    const browserContextId = targetInfo.browserContextId;
    if (origin) {
      await grantPersistentStorage(browserCdp, browserContextId, origin);
    }
    let closePromise = null;
    const close = () => {
      if (!closePromise) {
        closePromise = (async () => {
          try {
            await context.close();
          } finally {
            removeProfile();
          }
        })();
      }
      return closePromise;
    };
    return { context, controlPage, browserCdp, browserContextId, profileDir, close };
  } catch (err) {
    if (context) await context.close().catch(() => {});
    removeProfile();
    throw err;
  }
}

/**
 * Runs one isolated perf-gate phase in a fresh tab inside the shared disk-backed persistent browser:
 * clears disk OPFS + HTTP cache + cookies before opening, refreshes the Access JWT header and
 * persistent-storage grant, closes the tab in finally (releasing all workers/OPFS handles while keeping
 * controlPage and the single Chromium root alive), and clears origin storage again right after close.
 */
export async function withPerfPage(browser, { origin, token }, fn) {
  await clearOriginState(browser.browserCdp, origin);
  if (token && typeof browser.context.setExtraHTTPHeaders === 'function') {
    await browser.context.setExtraHTTPHeaders({ 'Cf-Access-Jwt-Assertion': token });
  }
  await grantPersistentStorage(browser.browserCdp, browser.browserContextId, origin);
  const page = await browser.context.newPage();
  try {
    if (typeof page.bringToFront === 'function') await page.bringToFront();
    const cdp = await browser.context.newCDPSession(page);
    return await fn({
      page,
      cdp,
      browserCdp: browser.browserCdp,
      browserContextId: browser.browserContextId,
      origin,
    });
  } finally {
    await page.close().catch(() => {});
    await clearOriginState(browser.browserCdp, origin).catch(() => {});
  }
}

const KIB_PER_MIB = 1024;
const BYTES_PER_MIB = 1024 * 1024;
const UTILITY_SUBTYPE_ARG = '--utility-sub-type=';
const SAFE_SUBTYPE_RE = /^[A-Za-z0-9._-]{1,64}$/;

function readProcText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function parseProcKiB(text, fieldName) {
  const m = new RegExp(`^${fieldName}:\\s+(\\d+)\\s+kB`, 'm').exec(String(text ?? ''));
  return m ? Number(m[1]) : null;
}

function kiBToMb(kib) {
  return typeof kib === 'number' && Number.isFinite(kib) && kib >= 0 ? round2(kib / KIB_PER_MIB) : null;
}

function sumKiBToMb(kibs) {
  const known = (kibs ?? []).filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  if (known.length === 0) return null;
  return round2(known.reduce((a, b) => a + b, 0) / KIB_PER_MIB);
}

function safeProcessTree(rootPid, procRoot = '/proc') {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
  try {
    return listProcessTree(rootPid, procRoot);
  } catch {
    return [];
  }
}

function parseUtilitySubType(cmdline) {
  const arg = String(cmdline ?? '')
    .split('\0')
    .find((a) => a.startsWith(UTILITY_SUBTYPE_ARG));
  if (arg === undefined) return null;
  const raw = arg.slice(UTILITY_SUBTYPE_ARG.length);
  if (!SAFE_SUBTYPE_RE.test(raw)) return null;
  const parts = raw.split('.');
  return parts[parts.length - 1] || raw;
}

/**
 * Issue #3135 / #3142: read-only per-PID Chromium RSS breakdown from /proc/<pid>/{status,cmdline,smaps_rollup}
 * using app/scripts/lib/chromium-rss.mjs. Strictly diagnostic and fail-safe on non-Linux or missing/exited PIDs;
 * never modifies processes or alters rssMb gating.
 */
export function collectChromiumRssBreakdown({
  rootPid = null,
  pids = null,
  procRoot = '/proc',
  statusByPid = null,
  atMs = null,
  phase = null,
} = {}) {
  try {
    const tree = Array.isArray(pids) ? pids : safeProcessTree(rootPid, procRoot);
    if (tree.length === 0) return null;

    const rawSamples = [];
    for (const pid of tree) {
      if (!Number.isInteger(pid) || pid <= 0) continue;
      const dir = path.join(procRoot, String(pid));
      const statusText = statusByPid instanceof Map && statusByPid.has(pid)
        ? statusByPid.get(pid)
        : readProcText(path.join(dir, 'status'));
      const vmRssKiB = parseVmRssKiB(statusText);
      if (vmRssKiB === null) continue;

      const cmdline = readProcText(path.join(dir, 'cmdline'));
      const role = cmdline !== null ? chromiumProcessType(cmdline) : 'unknown';
      const subType = cmdline !== null && role === 'utility' ? parseUtilitySubType(cmdline) : null;

      const smapsText = readProcText(path.join(dir, 'smaps_rollup'));
      const rollup = parseSmapsRollup(smapsText);
      const sharedCleanKiB = rollup !== null ? parseProcKiB(smapsText, 'Shared_Clean') : null;
      const sharedDirtyKiB = rollup !== null ? parseProcKiB(smapsText, 'Shared_Dirty') : null;
      const privateCleanKiB = rollup !== null ? parseProcKiB(smapsText, 'Private_Clean') : null;

      const rssFileKiB = parseProcKiB(statusText, 'RssFile');
      const rssShmemKiB = parseProcKiB(statusText, 'RssShmem');
      const fileKiB =
        rssFileKiB !== null
          ? rssFileKiB
          : rollup !== null && rollup.anonymousKiB !== null
            ? Math.max(0, rollup.rssKiB - rollup.anonymousKiB - (rssShmemKiB ?? 0))
            : null;

      rawSamples.push({
        pid,
        type: role,
        subType,
        rssKiB: vmRssKiB,
        pssKiB: rollup?.pssKiB ?? null,
        privateDirtyKiB: rollup?.privateDirtyKiB ?? null,
        anonymousKiB: rollup?.anonymousKiB ?? null,
        sharedCleanKiB,
        sharedDirtyKiB,
        privateCleanKiB,
        fileKiB,
        shmemKiB: rssShmemKiB,
      });
    }

    if (rawSamples.length === 0) return null;

    const summary = summarizeSamples(rawSamples);
    const byType = {};
    const typeOrder = Object.entries(summary.byType).sort(
      ([typeA, a], [typeB, b]) => (b.rssMb ?? -1) - (a.rssMb ?? -1) || typeA.localeCompare(typeB),
    );
    for (const [role, baseStats] of typeOrder) {
      const group = rawSamples.filter((s) => s.type === role);
      byType[role] = {
        count: baseStats.count,
        rssMb: baseStats.rssMb,
        pssMb: baseStats.pssMb,
        privateDirtyMb: sumKiBToMb(group.map((s) => s.privateDirtyKiB)),
        anonymousMb: sumKiBToMb(group.map((s) => s.anonymousKiB)),
        sharedCleanMb: sumKiBToMb(group.map((s) => s.sharedCleanKiB)),
        fileMb: sumKiBToMb(group.map((s) => s.fileKiB)),
        shmemMb: sumKiBToMb(group.map((s) => s.shmemKiB)),
      };
    }

    const processes = rawSamples
      .map((s) => ({
        pid: s.pid,
        role: s.type,
        subType: s.subType,
        vmRssMb: kiBToMb(s.rssKiB),
        pssMb: kiBToMb(s.pssKiB),
        privateDirtyMb: kiBToMb(s.privateDirtyKiB),
        anonymousMb: kiBToMb(s.anonymousKiB),
        sharedCleanMb: kiBToMb(s.sharedCleanKiB),
        fileMb: kiBToMb(s.fileKiB),
        shmemMb: kiBToMb(s.shmemKiB),
      }))
      .sort((a, b) => (b.vmRssMb ?? -1) - (a.vmRssMb ?? -1) || a.pid - b.pid);

    const totalRssMb = summary.rssMb;
    const topContributors = processes.slice(0, 5).map((p) => ({
      pid: p.pid,
      role: p.role,
      subType: p.subType,
      vmRssMb: p.vmRssMb,
      pssMb: p.pssMb,
      privateDirtyMb: p.privateDirtyMb,
      shareOfRssPct: totalRssMb && p.vmRssMb !== null ? round2((p.vmRssMb / totalRssMb) * 100) : null,
    }));

    return {
      rootPid: Number.isInteger(rootPid) ? rootPid : null,
      atMs: finiteNum(atMs),
      phase: typeof phase === 'string' && phase ? phase : null,
      processCount: summary.processCount,
      rssMb: summary.rssMb,
      pssMb: summary.pssMb,
      sharedDoubleCountMb:
        summary.rssMb !== null && summary.pssMb !== null ? round2(summary.rssMb - summary.pssMb) : null,
      privateDirtyMb: summary.privateDirtyMb,
      anonymousMb: summary.anonymousMb,
      sharedCleanMb: sumKiBToMb(rawSamples.map((s) => s.sharedCleanKiB)),
      sharedDirtyMb: sumKiBToMb(rawSamples.map((s) => s.sharedDirtyKiB)),
      privateCleanMb: sumKiBToMb(rawSamples.map((s) => s.privateCleanKiB)),
      fileMb: sumKiBToMb(rawSamples.map((s) => s.fileKiB)),
      shmemMb: sumKiBToMb(rawSamples.map((s) => s.shmemKiB)),
      byType,
      topContributors,
      processes,
    };
  } catch {
    return null;
  }
}

/** Attaches engineMemoryBytes comparison and per-phase peak RSS to a collected breakdown for perf-gate.json diagnostics. */
export function buildRssBreakdownDiagnostics(breakdown, { engineMemoryBytes = null, phasePeakRssMb = null } = {}) {
  if (!breakdown) return null;
  const engineBytes = finiteNum(engineMemoryBytes);
  const engineMemoryMb = engineBytes !== null ? round2(engineBytes / BYTES_PER_MIB) : null;
  const rendererRssMb = finiteNum(breakdown.byType?.renderer?.rssMb);
  const engineComparison =
    engineMemoryMb !== null
      ? {
          engineMemoryBytes: engineBytes,
          engineMemoryMb,
          rssMinusEngineMb: breakdown.rssMb !== null ? round2(breakdown.rssMb - engineMemoryMb) : null,
          pssMinusEngineMb: breakdown.pssMb !== null ? round2(breakdown.pssMb - engineMemoryMb) : null,
          rssToEngineRatio:
            breakdown.rssMb !== null && engineMemoryMb > 0 ? round2(breakdown.rssMb / engineMemoryMb) : null,
          rendererRssMb,
          rendererMinusEngineMb: rendererRssMb !== null ? round2(rendererRssMb - engineMemoryMb) : null,
        }
      : null;
  const phases =
    phasePeakRssMb && typeof phasePeakRssMb === 'object'
      ? Object.fromEntries(
          Object.entries(phasePeakRssMb).filter(([, v]) => typeof v === 'number' && Number.isFinite(v)),
        )
      : null;
  return {
    ...breakdown,
    engineComparison,
    phasePeakRssMb: phases && Object.keys(phases).length > 0 ? phases : null,
  };
}

function fmtMb(v, width = 9) {
  const s = typeof v === 'number' && Number.isFinite(v) ? v.toFixed(2) : 'n/a';
  return s.padStart(width);
}

function fmtSignedMb(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 'n/a';
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;
}

/** Formats a concise human-readable per-PID Chromium RSS breakdown table for CI Perf Gate logs. */
export function formatRssBreakdownTable(diag) {
  if (!diag || !Array.isArray(diag.processes) || diag.processes.length === 0) {
    return '[perf-gate] Chromium peak RSS breakdown: unavailable (missing /proc or no live Chromium PIDs)';
  }
  const meta = [
    `rootPid=${diag.rootPid ?? 'n/a'}`,
    diag.phase ? `phase=${diag.phase}` : null,
    diag.atMs !== null && diag.atMs !== undefined ? `atMs=${Math.round(diag.atMs)}ms` : null,
    `procs=${diag.processCount}`,
  ]
    .filter(Boolean)
    .join(', ');
  const lines = [
    `[perf-gate] Chromium peak RSS breakdown (${meta}):`,
    `  Totals (MiB): VmRSS=${fmtMb(diag.rssMb, 0)} | Pss=${fmtMb(diag.pssMb, 0)}${diag.sharedDoubleCountMb !== null ? ` (sharedDoubleCount=${diag.sharedDoubleCountMb.toFixed(2)})` : ''} | Private_Dirty=${fmtMb(diag.privateDirtyMb, 0)} | Anonymous=${fmtMb(diag.anonymousMb, 0)} | Shared_Clean=${fmtMb(diag.sharedCleanMb, 0)} | File=${fmtMb(diag.fileMb, 0)} | Shmem=${fmtMb(diag.shmemMb, 0)}`,
  ];

  if (diag.engineComparison) {
    const ec = diag.engineComparison;
    const ratio = ec.rssToEngineRatio !== null ? ` (${ec.rssToEngineRatio.toFixed(2)}x)` : '';
    const rend =
      ec.rendererMinusEngineMb !== null ? ` | rendererVmRSS-engine=${fmtSignedMb(ec.rendererMinusEngineMb)} MiB` : '';
    lines.push(
      `  Engine WASM:  engineMemory=${ec.engineMemoryMb.toFixed(2)} MiB (${ec.engineMemoryBytes} B) | VmRSS-engine=${fmtSignedMb(ec.rssMinusEngineMb)} MiB${ratio} | Pss-engine=${fmtSignedMb(ec.pssMinusEngineMb)} MiB${rend}`,
    );
  }

  if (diag.phasePeakRssMb && Object.keys(diag.phasePeakRssMb).length > 0) {
    const phaseStr = Object.entries(diag.phasePeakRssMb)
      .map(([k, v]) => `${k}=${v.toFixed(2)}`)
      .join(', ');
    lines.push(`  Phase peaks (MiB): ${phaseStr}`);
  }

  const byTypeEntries = Object.entries(diag.byType ?? {});
  if (byTypeEntries.length > 0) {
    const roleStr = byTypeEntries
      .map(([role, s]) => `${role}(x${s.count}) VmRSS=${fmtMb(s.rssMb, 0)} Pss=${fmtMb(s.pssMb, 0)}`)
      .join(' | ');
    lines.push(`  By role (MiB): ${roleStr}`);
  }

  if (Array.isArray(diag.topContributors) && diag.topContributors.length > 0) {
    const topStr = diag.topContributors
      .slice(0, 3)
      .map((c, idx) => {
        const label = c.subType ? `${c.role}(${c.subType})` : c.role;
        const share = c.shareOfRssPct !== null ? `${c.shareOfRssPct.toFixed(1)}%` : 'n/a';
        return `#${idx + 1} ${label} pid=${c.pid} VmRSS=${fmtMb(c.vmRssMb, 0)} MiB (${share}, Pss=${fmtMb(c.pssMb, 0)}, PrivDirty=${fmtMb(c.privateDirtyMb, 0)})`;
      })
      .join('; ');
    lines.push(`  Top contributors: ${topStr}`);
  }

  const roleColWidth = Math.max(
    12,
    ...diag.processes.map((p) => (p.subType ? `${p.role} (${p.subType})`.length : p.role.length)),
  );
  lines.push(
    `  ${'Role'.padEnd(roleColWidth)} ${'PID'.padStart(7)} ${'VmRSS'.padStart(9)} ${'Pss'.padStart(9)} ${'PrivDirty'.padStart(10)} ${'Anon'.padStart(9)} ${'ShrClean'.padStart(9)} ${'File'.padStart(9)} ${'Shmem'.padStart(9)}`,
    `  ${'-'.repeat(roleColWidth)} ${'-'.repeat(7)} ${'-'.repeat(9)} ${'-'.repeat(9)} ${'-'.repeat(10)} ${'-'.repeat(9)} ${'-'.repeat(9)} ${'-'.repeat(9)} ${'-'.repeat(9)}`,
  );
  for (const p of diag.processes) {
    const roleLabel = p.subType ? `${p.role} (${p.subType})` : p.role;
    lines.push(
      `  ${roleLabel.padEnd(roleColWidth)} ${String(p.pid).padStart(7)} ${fmtMb(p.vmRssMb, 9)} ${fmtMb(p.pssMb, 9)} ${fmtMb(p.privateDirtyMb, 10)} ${fmtMb(p.anonymousMb, 9)} ${fmtMb(p.sharedCleanMb, 9)} ${fmtMb(p.fileMb, 9)} ${fmtMb(p.shmemMb, 9)}`,
    );
  }
  return lines.join('\n');
}

/**
 * Matches a NUL-delimited Linux /proc/<pid>/cmdline strictly to the active persistent context's
 * --user-data-dir=<profileDir> Chromium browser root (with --remote-debugging-pipe and no --type=*)
 * so unrelated browsers or lingering processes from previous phases never skew rssMb.
 */
export function matchesProfileRoot(cmdline, profileDir) {
  const raw = String(cmdline ?? '');
  if (!profileDir || !raw) return false;
  const argv = raw.split('\0').filter((a) => a.length > 0);
  if (argv.some((a) => a.startsWith('--type='))) return false;
  if (!argv.includes('--remote-debugging-pipe')) return false;
  const eqArg = `--user-data-dir=${profileDir}`;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === eqArg) return true;
    if (argv[i] === '--user-data-dir' && argv[i + 1] === profileDir) return true;
  }
  return false;
}

/**
 * Issue #1819 / #3135: finds the Chromium root process PID of a Playwright persistent context: a descendant of
 * parentPid started with --remote-debugging-pipe (without --type=) and matching --user-data-dir=<profileDir>.
 * Playwright's launchPersistentContext() documents BrowserContext.browser() === null and Browser has no process()
 * handle (only launchServer's BrowserServer does), so the root PID is resolved from /proc.
 */
export function findProfileRootPid(profileDir, procRoot = '/proc', parentPid = process.pid) {
  if (!profileDir) return null;
  for (const pid of safeProcessTree(parentPid, procRoot)) {
    const cmdline = readProcText(path.join(procRoot, String(pid), 'cmdline'));
    if (cmdline !== null && matchesProfileRoot(cmdline, profileDir)) return pid;
  }
  return null;
}

/**
 * Issue #1819 / #3135: samples the single disk-backed Chromium browser's resident memory (the root process matching
 * --user-data-dir=<profileDir> and every descendant under it, VmRSS) and the live OS pthread workers of its browser
 * context every 500 ms, from browser launch until stop(). The peaks across all phases (P1/P2/P3) are the p1 memory
 * metrics (rssMb, osWorkerCount), preserving full cross-phase memory visibility pinned to tools/perf-gate/baseline.json.
 * A spike shorter than the 500 ms interval can be missed: the gate measures sustained resident memory and worker
 * counts, not transients. When a new global rssMb peak is observed, captures a read-only per-PID
 * /proc/<pid>/{cmdline,smaps_rollup} diagnostic breakdown (zero extra cost on non-peak ticks, fail-safe on
 * non-Linux or missing /proc entries).
 */
export function startMemorySampler(
  browserCdp,
  {
    procRoot = '/proc',
    parentPid = process.pid,
    profileDir = null,
    rootPid: explicitRootPid = undefined,
    findRootPid = (dir) => findProfileRootPid(dir, procRoot, parentPid),
    intervalMs = 500,
  } = {},
) {
  let rootPid = explicitRootPid !== undefined ? explicitRootPid : (profileDir ? findRootPid(profileDir) : null);
  if (rootPid === null) {
    log('memory: the Chromium root process (--remote-debugging-pipe) was not found; will retry or report rssMb as missing');
  }
  const startedAt = performance.now();
  let peakRssMb = null;
  let peakBreakdown = null;
  const phasePeakRssMb = {};
  let phase = 'init';
  let peakWorkers = null;
  let hasActiveContext = false;
  let contextId = null;
  let busy = false;
  let stopped = null;
  const sampleRss = () => {
    if (rootPid === null && explicitRootPid === undefined && profileDir) {
      rootPid = findRootPid(profileDir);
    }
    if (rootPid === null) return;
    const pids = safeProcessTree(rootPid, procRoot);
    const statusByPid = new Map();
    const mb = sumRssMb(pids.map((pid) => {
      const statusText = readProcText(path.join(procRoot, String(pid), 'status'));
      if (statusText !== null) statusByPid.set(pid, statusText);
      return parseVmRssKiB(statusText);
    }));
    if (mb === null) return;
    if (phasePeakRssMb[phase] === undefined || mb > phasePeakRssMb[phase]) {
      phasePeakRssMb[phase] = mb;
    }
    if (peakRssMb === null || mb > peakRssMb) {
      peakRssMb = mb;
      const snap = collectChromiumRssBreakdown({
        rootPid,
        pids,
        procRoot,
        statusByPid,
        atMs: round2(performance.now() - startedAt),
        phase,
      });
      if (snap !== null) peakBreakdown = snap;
    }
  };
  const sampleWorkers = async () => {
    if (busy || !hasActiveContext || !browserCdp) return;
    busy = true;
    try {
      const { targetInfos } = await browserCdp.send('Target.getTargets', {});
      const n = countOsPthreadWorkers(targetInfos, contextId);
      if (peakWorkers === null || n > peakWorkers) peakWorkers = n;
    } catch {
      /* the next sample tries again */
    } finally {
      busy = false;
    }
  };
  const timer = intervalMs > 0
    ? setInterval(() => {
        sampleRss();
        void sampleWorkers();
      }, intervalMs)
    : null;
  return {
    setContext: (id) => {
      hasActiveContext = true;
      contextId = id;
      sampleRss();
      void sampleWorkers();
    },
    setPhase: (nextPhase) => {
      if (typeof nextPhase === 'string' && nextPhase) phase = nextPhase;
    },
    sampleNow: () => {
      sampleRss();
      void sampleWorkers();
    },
    stop: async () => {
      if (stopped) return stopped;
      if (timer !== null) clearInterval(timer);
      for (let i = 0; i < 40 && busy; i++) await sleep(50);
      sampleRss();
      stopped = {
        rssMb: peakRssMb,
        osWorkerCount: peakWorkers,
        rssBreakdown: peakBreakdown,
        phasePeakRssMb: { ...phasePeakRssMb },
      };
      return stopped;
    },
  };
}

async function runBootProbe(browser, delivery, runs) {
  const bootSamples = [];
  let topInterp = [];

  for (let i = 0; i < runs; i++) {
    await withPerfPage(
      browser,
      {
        origin: delivery.origin,
        token: delivery.newToken(),
      },
      async (pg) => {
        const { tel, elapsedMs: elapsed, stalledAttempts } = await runBootAttempts({
          maxTries: BOOT_START_TRIES,
          stallLimitMs: BOOT_STALL_LIMIT_MS,
          finalLimitMs: BOOT_FINAL_LIMIT_MS,
          attemptFn: async ({ limitMs }) => {
            const t0 = Date.now();
            await pg.page.goto(`${delivery.origin}/`, { waitUntil: 'commit', timeout: 120000 });
            let cur = null;
            while (Date.now() - t0 < limitMs) {
              cur = await pg.page.evaluate(READ_TELEMETRY).catch(() => null);
              if (cur && (cur.state === 'engine-idle' || cur.state === 'error' || cur.state === 'exited')) break;
              await sleep(100);
            }
            return { tel: cur, elapsedMs: Date.now() - t0 };
          },
          onStall: ({ attempt, maxTries, limitMs, elapsedMs: stallMs, tel: stallTel }) => {
            log(`P1 boot ${i + 1}/${runs} attempt ${attempt}/${maxTries} stalled (state=${stallTel?.state ?? 'null'}, elapsed=${stallMs}ms > ${limitMs}ms); reloading`);
          },
        });
        if (!tel || tel.state !== 'engine-idle') {
          const rawDiag = await pg.page.evaluate(() => {
            const a = window.__app;
            if (!a) return { appMissing: true, readyState: document.readyState, title: document.title };
            const pageLines = typeof a.pageLog === 'function' ? a.pageLog() : [];
            const engineLines = typeof a.engineLog === 'function' ? a.engineLog() : [];
            return {
              appMissing: false,
              state: a.state ?? null,
              timeline: a.timeline ?? {},
              error: a.error ? String(a.error.what ?? a.error.message ?? a.error).slice(0, 600) : null,
              exit: a.exit ? { reason: a.exit.reason ?? null, code: a.exit.code ?? null, message: String(a.exit.message ?? '').slice(0, 400) } : null,
              pageLog: Array.isArray(pageLines) ? pageLines.slice(-20).map((l) => String(l).slice(0, 240)) : [],
              engineLog: Array.isArray(engineLines) ? engineLines.slice(-20).map((l) => String(l).slice(0, 240)) : [],
            };
          }).catch((e) => ({ evalError: String(e?.message ?? e) }));
          const info = formatBootTimeoutDiagnostic({ run: i + 1, elapsedMs: elapsed, tel, diag: rawDiag });
          log(`P1 boot ${i + 1}/${runs} FAILED: ${info.message}`);
          if (info.diagnostics.pageLog.length > 0) {
            log(`P1 boot ${i + 1} pageLog tail:\n${info.diagnostics.pageLog.map((l) => `  [page] ${l}`).join('\n')}`);
          }
          if (info.diagnostics.engineLog.length > 0) {
            log(`P1 boot ${i + 1} engineLog tail:\n${info.diagnostics.engineLog.map((l) => `  [engine] ${l}`).join('\n')}`);
          }
          const err = new Error(info.message);
          err.diagnostics = info.diagnostics;
          err.summaryLines = info.summaryLines;
          throw err;
        }
        if (finiteNum(tel.interp?.insns) !== null && Array.isArray(tel.interp?.top)) {
          topInterp = tel.interp.top;
        }
        const sample = classifyBootAttempt({ tel, stalledAttempts });
        bootSamples.push(sample);
        log(`P1 boot ${i + 1}/${runs}: first_pixel=${round2(sample.firstPixelMs) ?? 'null'}ms engine_idle=${round2(sample.engineIdleMs) ?? 'null'}ms stalls=${sample.startStalls ?? 'null'} interpInsns=${sample.interpInsns ?? 'null'} engineMemoryBytes=${sample.engineMemoryBytes ?? 'null'}`);
      },
    );
  }
  const agg = extractBootMetrics(bootSamples);
  return {
    ...agg,
    topInterp,
    samples: {
      firstPixels: bootSamples.map((s) => s.firstPixelMs),
      engineIdles: bootSamples.map((s) => s.engineIdleMs),
      bootInsns: bootSamples.map((s) => s.interpInsns),
      engineMems: bootSamples.map((s) => s.engineMemoryBytes),
    },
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

  // Focus window first so clicking its caption to start dragging does not change focused/unfocused titlebar color in topDiff
  await guest.move(a);
  await guest.press(a, 'left', 1);
  await sleep(120);
  await guest.move({ x: Math.max(8, a.x), y: 1060 });
  const picBefore = await picture(guest);
  await guest.move(a);
  const tel0 = await page.evaluate(READ_TELEMETRY);
  const seenSeqs = new Set((tel0?.latency ?? []).map((r) => r[0]));

  const visualHashes = new Set();
  let visualSamples = 0;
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
      if (buf) {
        visualSamples++;
        visualHashes.add(crypto.createHash('sha1').update(buf).digest('hex'));
      }
    }
    await sleep(16);
  }
  await guest.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' });
  const tDrop = performance.now();
  const tel1 = await page.evaluate(READ_TELEMETRY);

  const activeSecs = Math.max(0.05, (tDrop - tStart) / 1000);
  const boundingRect = {
    x: Math.max(0, Math.min(win.ax, win.ax + Math.round(dx * k)) - 8),
    y: Math.max(0, Math.min(win.ay, win.ay + Math.round(dy * k)) - 8),
    w: win.w + Math.abs(Math.round(dx * k)) + 16,
    h: win.h + Math.abs(Math.round(dy * k)) + 16,
  };
  let prevPic = await picture(guest);
  const postDropSamples = [];
  do {
    await sleep(40);
    const tMs = performance.now() - tDrop;
    const curPic = await picture(guest);
    const diff = changedIn(prevPic, curPic, boundingRect);
    postDropSamples.push({ tMs: Math.round(tMs), changedPx: diff.n });
    prevPic = curPic;
  } while (performance.now() - tDrop < 450);

  await guest.move({ x: Math.max(8, b.x), y: 1060 });
  const picAfter = await picture(guest);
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
  const dPresents = counterDelta(tel0?.presents, tel1?.presents);
  const dragEval = evaluateDragResponsiveness({
    activePresentFps: dPresents !== null ? dPresents / activeSecs : null,
    minActivePresentFps: software ? 4 : 16,
    postDropSamples,
    maxTailMotionMs: 150,
    topEdgeDiffShare: topDiff.share,
    leftEdgeDiffShare: leftDiff.share,
    maxEdgeDiffShare: 0.08,
    exposedTopBlank,
    exposedLeftBlank,
    maxExposedBlank: 0.05,
  });

  return {
    ...extractDragMetrics({
      tel0,
      tel1,
      seenSeqs,
      activeSecs,
      uniqueHashes: visualHashes.size,
      totalSamples: visualSamples,
      tailMotionMs: postDropSamples.length > 0 ? dragEval.lastMotionMs : null,
      topDiffShare: topDiff.total > 0 ? topDiff.share : null,
      leftDiffShare: leftDiff.total > 0 ? leftDiff.share : null,
      exposedTopBlank,
      exposedLeftBlank,
    }),
    visualHashesCount: visualHashes.size,
    visualSamplesCount: visualSamples,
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
  const maxMs = software ? 1450 : 900;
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
    ledFadeOutMs: fadeOut.toggled ? finiteNum(fadeOut.fadeCompleteMs) : null,
    ledFadeInMs: fadeIn.toggled ? finiteNum(fadeIn.fadeCompleteMs) : null,
    ledInterpInsns: interpDelta.available ? interpDelta.insns : null,
    topInterp: interpDelta.top,
  };
}

async function measureSongModeAudio(guest, page) {
  const projectName = 'Basic-808-4ch-beat';

  // Ensure Channel Rack is visible and program a real 4-channel 808 beat (Kick, Clap, Hat, Snare through Limiter + Master)
  let rack = (await table(guest)).find((w) => w.cls === RACK && w.vis);
  if (!rack) {
    await guest.focusDesktop();
    await guest.key('F6', 'F6', 117);
    rack = (await waitRow(guest, (w) => w.cls === RACK && w.vis, 10000)).row;
  }
  if (!rack) throw new Error('P3: Channel Rack (TStepSeqForm) not found');
  const rackRect = { x: rack.ax, y: rack.ay, w: rack.w, h: rack.h };
  const stepsToClick = [
    [0, 0], [0, 4], [0, 8], [0, 12], // 4-on-the-floor 808 Kick
    [1, 4], [1, 12],                 // 808 Clap
    [2, 2], [2, 6], [2, 10], [2, 14], // 808 Hat
    [3, 12],                          // 808 Snare
  ];
  for (const [row, col] of stepsToClick) {
    const pt = rackPoint(rackRect, row, col);
    await guest.click(pt.x, pt.y);
    await sleep(60);
  }

  // Ensure WebAudio AudioContext + AudioWorklet node are running before pressing Space
  const waitAudio = async (pred, ms) => {
    const t0 = Date.now();
    let last = null;
    while (Date.now() - t0 < ms) {
      last = (await page.evaluate(READ_TELEMETRY).catch(() => null))?.audio ?? null;
      if (last && pred(last)) return last;
      await sleep(250);
    }
    return last;
  };

  await guest.focusDesktop();
  await guest.key('F24', 'F24', 0x87);
  let au = await waitAudio((a) => a.ctxState === 'running' && a.nodeReady === true, 5000);
  if (!au || au.ctxState !== 'running' || !au.nodeReady) {
    await guest.key('ShiftLeft', 'Shift', 16);
    au = await waitAudio((a) => a.ctxState === 'running' && a.nodeReady === true, 5000);
  }
  log(`P3 audio ctx ready: ctxState=${au?.ctxState ?? 'null'} nodeReady=${au?.nodeReady ?? false} status=${au?.status ?? 'null'}`);
  if (!au || au.ctxState !== 'running' || !au.nodeReady) {
    throw new Error(`P3 audio context did not start (ctxState=${au?.ctxState ?? 'null'}, nodeReady=${au?.nodeReady ?? false})`);
  }

  // Start transport directly with space() (keyDown with text:' ' + keyUp) and warm up 1.5s past initial start
  const sBefore = await snap(guest);
  await space(guest);
  const auPlay = await waitAudio((a) => (a.nonSilentQuanta ?? 0) > sBefore.n + 20, 6000);
  const dNonSilent = (auPlay?.nonSilentQuanta ?? sBefore.n) - sBefore.n;
  log(`P3 after space(): nonSilent=+${dNonSilent} peak=${round2(auPlay?.peak ?? 0)} asioAvg=${round2(auPlay?.asioCpuPctAvg ?? 0)}%`);
  if (!auPlay || dNonSilent <= 20) {
    throw new Error(`P3 audio did not produce sound (nonSilent=+${dNonSilent}, status=${auPlay?.status ?? 'null'})`);
  }
  await sleep(1000);

  const tel0 = await page.evaluate(READ_TELEMETRY);
  const busyP = busyPctOver(page, 15000);
  // 5s steady playback + 10s simultaneous 200Hz mouse UI load
  await sleep(5000);
  await moveMouse(guest, { ms: 10000, hz: 200 });
  const busy = await busyP;
  const tel1 = await page.evaluate(READ_TELEMETRY);

  await space(guest);
  await sleep(300);

  const audioMetrics = extractAudioMetrics({ tel0, tel1, busy });
  return {
    projectName,
    p3: audioMetrics.p3,
    topInterp: audioMetrics.topInterp,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const baseline = JSON.parse(fs.readFileSync(args.baseline, 'utf8'));
  if (!fs.existsSync(bundleDir)) throw new Error(`missing bundle at ${bundleDir}`);

  const calib = calibrateCpu(baseline.calibration);
  log(`Runner CPU calibration: calibMs=${calib.calibMs}ms cpuScale=${calib.cpuScale}x`);

  const workDir = fs.mkdtempSync(path.join(repo, '.tmp-perf-gate-'));
  let delivery = null, proxy = null, browser = null, mem = null;
  let software = true;
  let p1 = null;
  let p2 = null;
  let p3Out = null;
  const allHot = [];
  let wroteOutputs = false;
  let finishedMemory = false;
  let rssBreakdown = null;

  const finishMemory = async () => {
    if (finishedMemory || !mem) return null;
    finishedMemory = true;
    const peak = await mem.stop();
    if (p1) {
      p1.rssMb = peak.rssMb;
      p1.osWorkerCount = peak.osWorkerCount;
    }
    rssBreakdown = buildRssBreakdownDiagnostics(peak.rssBreakdown, {
      engineMemoryBytes: p1?.engineMemoryBytes ?? null,
      phasePeakRssMb: peak.phasePeakRssMb,
    });
    log(`memory peaks over the run: rssMb=${peak.rssMb ?? 'null'} osWorkerCount=${peak.osWorkerCount ?? 'null'}`);
    if (rssBreakdown) {
      process.stderr.write(`${formatRssBreakdownTable(rssBreakdown)}\n`);
    }
    return peak;
  };

  const writeErrorOutputs = (err) => {
    if (wroteOutputs) return;
    wroteOutputs = true;
    const msg = String(err?.message ?? err);
    const errorDiagnostics = err?.diagnostics
      ? { ...err.diagnostics, rssBreakdown }
      : rssBreakdown
        ? { rssBreakdown }
        : null;
    const partial = {
      timestamp: new Date().toISOString(),
      calibration: calib,
      softwareRenderer: software,
      project: p3Out?.projectName ?? null,
      error: msg,
      diagnostics: errorDiagnostics,
      measured: { p1, p2, p3: p3Out?.p3 ?? null, hotInterpTop: allHot },
      report: null,
    };
    if (args.out) {
      fs.mkdirSync(path.dirname(args.out), { recursive: true });
      fs.writeFileSync(args.out, `${JSON.stringify(partial, null, 2)}\n`);
    }
    if (args.summary) {
      const mdLines = [
        '## Tier-1 Performance Regression Gate (L-105): FAIL (Runner/Suite Error)',
        '',
        `- **Renderer**: ${software ? 'software-2d (CI headless)' : 'webgl2-gpu'} | **CPU Scale**: \`${calib.cpuScale}x\` (\`calibMs=${calib.calibMs}ms\`)`,
        `- **Error**: \`${msg.replace(/`/g, "'").slice(0, 400)}\``,
        `- **Completed suites before error**: P1=${p1 ? 'yes' : 'no'}, P2=${p2 ? 'yes' : 'no'}, P3=${p3Out ? 'yes' : 'no'}`,
      ];
      if (Array.isArray(err?.summaryLines) && err.summaryLines.length > 0) {
        mdLines.push(...err.summaryLines);
      }
      mdLines.push('');
      fs.appendFileSync(args.summary, mdLines.join('\n'));
    }
  };

  try {
    const objects = bundleObjects(bundleDir, brDir, BUNDLE);
    delivery = await startDelivery({ appDir, workDir, objects, log });
    proxy = await startProxy({ origin: delivery.origin, token: delivery.newToken() });
    browser = await launchPerfBrowser('raf', proxy.port, {
      cssWidth: 1920,
      cssHeight: 1080,
      dpr: 1,
      origin: delivery.origin,
      token: delivery.newToken(),
    });
    mem = startMemorySampler(browser.browserCdp, { profileDir: browser.profileDir });
    mem.setContext(browser.browserContextId);

    // Suite 1: P1 Boot & Size
    mem.setPhase('p1-boot');
    const buildStats = readBuildStats();
    const boot = await runBootProbe(browser, delivery, args.runs);
    allHot.push(...(boot.topInterp ?? []));
    p1 = {
      wasmBrBytes: buildStats.wasmBrBytes,
      seedBrBytes: buildStats.seedBrBytes,
      bootTransferBrBytes: buildStats.bootTransferBrBytes,
      aotCoveragePct: buildStats.aotCoveragePct,
      firstPixelMs: boot.firstPixelMs,
      engineIdleMs: boot.engineIdleMs,
      startStalls: boot.startStalls,
      bootInterpInsns: boot.bootInterpInsns,
      engineMemoryBytes: boot.engineMemoryBytes,
      rssMb: null,
      osWorkerCount: null,
    };

    // Suite 2: P2 Interactive UI & Drag on a clean 1920x1080 dpr1 page
    mem.setPhase('p2-ui');
    await withPerfPage(
      browser,
      {
        origin: delivery.origin,
        token: delivery.newToken(),
      },
      async (pg2) => {
        await pg2.page.goto(`${delivery.origin}/`, { waitUntil: 'load', timeout: 120000 });
        const guest = new Guest(pg2.page, pg2.cdp, delivery.origin);
        const start = await startDefault(guest, log);
        if (!start.ok) throw new Error(`startDefault (P2) failed: ${start.notes.join(' | ')}`);
        software = await isSoftwareRenderer(guest);
        log(`Renderer detected: ${software ? 'software-2d' : 'webgl2-gpu'}`);

        // Playlist drag
        await guest.key('F5', 'F5', 0x74);
        const plWait = await waitRow(guest, (w) => w.cls === PIANO_ROLL && String(w.text ?? '').startsWith('Playlist') && w.vis, 10000);
        const pl = plWait.row ?? (await table(guest)).find((w) => w.cls === PIANO_ROLL && w.vis);
        if (!pl) throw new Error('Playlist window not found after F5');
        const plDrag = await measureWindowDrag(guest, pg2.page, pl, 110, 70, software, 30);
        allHot.push(...plDrag.topInterp);
        log(`P2 Playlist drag: presentFps=${plDrag.presentFps ?? 'null'} uniqueFps=${plDrag.uniqueVisualFps ?? 'null'} uniqueHashes=${plDrag.visualHashesCount}/${plDrag.visualSamplesCount} cpuMs=${plDrag.frameCpuMs ?? 'null'} latP95=${plDrag.latencyP95Ms ?? 'null'}ms tail=${plDrag.tailMotionMs ?? 'null'}ms uploads=${plDrag.uploadsPerPresent ?? 'null'} gl=${plDrag.glCallsPerPresent ?? 'null'} bytes=${plDrag.uploadBytesPerPresent ?? 'null'} edge=${round2(plDrag.edgeDiffShare) ?? 'null'} blank=${round2(plDrag.exposedBlank) ?? 'null'}`);

        // Piano Roll drag
        await guest.focusDesktop();
        await guest.key('F7', 'F7', 118);
        const prWait = await waitRow(guest, (w) => w.cls === PIANO_ROLL && String(w.text ?? '').startsWith('Piano roll') && w.vis, 10000);
        if (!prWait.row) throw new Error('Piano roll window not found after F7');
        const prDrag = await measureWindowDrag(guest, pg2.page, prWait.row, 110, 70, software, 30);
        allHot.push(...prDrag.topInterp);
        log(`P2 Piano Roll drag: presentFps=${prDrag.presentFps ?? 'null'} uniqueFps=${prDrag.uniqueVisualFps ?? 'null'} uniqueHashes=${prDrag.visualHashesCount}/${prDrag.visualSamplesCount} cpuMs=${prDrag.frameCpuMs ?? 'null'} tail=${prDrag.tailMotionMs ?? 'null'}ms uploads=${prDrag.uploadsPerPresent ?? 'null'} gl=${prDrag.glCallsPerPresent ?? 'null'} bytes=${prDrag.uploadBytesPerPresent ?? 'null'} edge=${round2(prDrag.edgeDiffShare) ?? 'null'}`);

        // Mute/Solo LED fade
        const led = await measureLedFade(guest, pg2.page, software);
        allHot.push(...led.topInterp);
        log(`P2 LED fade: out=${led.ledFadeOutMs ?? 'null'}ms in=${led.ledFadeInMs ?? 'null'}ms interp=${led.ledInterpInsns ?? 'null'}`);

        // Menu click latency (reset focus cleanly before measuring File dropdown)
        await guest.focusDesktop();
        await guest.escape();
        await sleep(250);
        const telMenu0 = await pg2.page.evaluate(READ_TELEMETRY);
        let menu = await menuLatency(guest, 'File', 6);
        if (menu.median === null) {
          await guest.focusDesktop();
          await guest.escape();
          await sleep(300);
          menu = await menuLatency(guest, 'File', 6);
        }
        const telMenu1 = await pg2.page.evaluate(READ_TELEMETRY);
        const menuInterp = deltaInterpStats(telMenu0?.interp, telMenu1?.interp);
        allHot.push(...menuInterp.top);
        log(`P2 Menu latency: median=${round2(menu.median) ?? 'null'}ms interp=${menuInterp.available ? menuInterp.insns : 'null'}`);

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
          menuLatencyMedianMs: finiteNum(menu.median),
          menuInterpInsns: menuInterp.available ? menuInterp.insns : null,
        };
      },
    );

    // Suite 3: P3 Song Mode Audio on a fresh clean post-startDefault page (zero P2 focus/menu carryover)
    mem.setPhase('p3-audio');
    await withPerfPage(
      browser,
      {
        origin: delivery.origin,
        token: delivery.newToken(),
      },
      async (pg3) => {
        await pg3.page.goto(`${delivery.origin}/`, { waitUntil: 'load', timeout: 120000 });
        const guest3 = new Guest(pg3.page, pg3.cdp, delivery.origin);
        const start3 = await startDefault(guest3, log);
        if (!start3.ok) throw new Error(`startDefault (P3) failed: ${start3.notes.join(' | ')}`);
        p3Out = await measureSongModeAudio(guest3, pg3.page);
        allHot.push(...p3Out.topInterp);
        log(`P3 Audio (${p3Out.projectName}): UR=${p3Out.p3.underrunQuanta} gap=${p3Out.p3.gapFrames} skipped=${p3Out.p3.engineSkippedFrames} lateLost=${p3Out.p3.engineLateWriteLost} nonSilent=${p3Out.p3.nonSilentQuanta} asioAvg=${round2(p3Out.p3.asioCpuPctAvg)}% asioP95=${round2(p3Out.p3.asioCpuPctP95)}% over100=${p3Out.p3.asioOver100} uiBusy=${round2(p3Out.p3.uiBusyPct)}% interp=${p3Out.p3.audioInterpInsns}`);
      },
    );

    await finishMemory();
    const measured = { p1, p2, p3: p3Out.p3, hotInterpTop: allHot };
    const report = evaluatePerfReport(measured, baseline, { softwareRenderer: software, cpuScale: calib.cpuScale });
    const full = {
      timestamp: new Date().toISOString(),
      calibration: calib,
      project: p3Out.projectName,
      measured,
      diagnostics: {
        rssBreakdown,
      },
      report,
    };
    const md = formatSummaryMarkdown(report, { calibMs: calib.calibMs, project: p3Out.projectName });

    wroteOutputs = true;
    if (args.summary) fs.appendFileSync(args.summary, md);
    if (args.out) {
      fs.mkdirSync(path.dirname(args.out), { recursive: true });
      fs.writeFileSync(args.out, `${JSON.stringify(full, null, 2)}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(full, null, 2)}\n`);
    }
    process.stderr.write(`\n${md}\n`);
    process.exitCode = report.pass ? 0 : 1;
  } catch (err) {
    await finishMemory().catch(() => {});
    writeErrorOutputs(err);
    throw err;
  } finally {
    if (mem) await mem.stop().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    if (proxy) await proxy.close().catch(() => {});
    if (delivery) await delivery.close().catch(() => {});
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isDirectRun) {
  await main().catch((e) => {
    process.stderr.write(`[perf-gate] FATAL: ${String(e?.stack ?? e)}\n`);
    process.exit(1);
  });
}
