// tools/perf-gate/eval.mjs — Pure evaluation, CPU calibration & Markdown formatting for the L-105 Perf Gate.
// Zero external dependencies so Tier-0 unit tests run without Playwright installed.

export function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

export function round2(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

export function percentile(values, p) {
  const arr = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (arr.length === 0) return null;
  const idx = Math.min(arr.length - 1, Math.max(0, Math.ceil((p / 100) * arr.length) - 1));
  return arr[idx];
}

export function median(values) {
  const arr = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (arr.length === 0) return null;
  const m = Math.floor(arr.length / 2);
  return arr.length % 2 === 1 ? arr[m] : (arr[m - 1] + arr[m]) / 2;
}

/**
 * Deterministic ~50ms JS integer+float micro-calibration kernel.
 * Returns runner cpuScale = clamp(calibMs / refMs, minScale, maxScale) so noisy-neighbor
 * GitHub-Hosted VMs do not cause spurious flakes while real regressions still fail.
 */
export function calibrateCpu(cfg = { refMs: 50, minScale: 0.85, maxScale: 1.8 }, iters = 3_500_000) {
  const t0 = performance.now();
  let acc = 0x12345678 | 0;
  let flt = 1.0001;
  for (let i = 1; i <= iters; i++) {
    acc = (Math.imul(acc ^ i, 2654435761) + (acc >>> 13)) | 0;
    if ((i & 7) === 0) flt = (flt * 1.0000013 + (acc & 255) * 1e-6) % 1024;
  }
  const calibMs = Math.max(1, performance.now() - t0);
  const refMs = cfg.refMs > 0 ? cfg.refMs : 50;
  const cpuScale = clamp(calibMs / refMs, cfg.minScale ?? 0.85, cfg.maxScale ?? 1.8);
  return { calibMs: round2(calibMs), cpuScale: round2(cpuScale), checksum: (acc ^ Math.floor(flt)) >>> 0 };
}

/** Computes delta between two window.__app.interpStats() snapshots. */
export function deltaInterpStats(before, after) {
  if (!after || typeof after.insns !== 'number') {
    return { available: false, calls: null, insns: null, top: [] };
  }
  const bCalls = typeof before?.calls === 'number' ? before.calls : 0;
  const bInsns = typeof before?.insns === 'number' ? before.insns : 0;
  const beforeMap = new Map();
  for (const row of before?.top ?? []) {
    if (row && row.va != null) beforeMap.set(String(row.va), row);
  }
  const top = [];
  for (const row of after.top ?? []) {
    if (!row || row.va == null) continue;
    const prev = beforeMap.get(String(row.va));
    const dCalls = Math.max(0, (row.calls ?? 0) - (prev?.calls ?? 0));
    const dInsns = Math.max(0, (row.insns ?? 0) - (prev?.insns ?? 0));
    if (dInsns > 0 || dCalls > 0) top.push({ va: String(row.va), calls: dCalls, insns: dInsns });
  }
  top.sort((a, b) => b.insns - a.insns || b.calls - a.calls);
  return {
    available: true,
    calls: Math.max(0, (after.calls ?? 0) - bCalls),
    insns: Math.max(0, after.insns - bInsns),
    top: top.slice(0, 10),
  };
}

/** Issue #1819: the resident set size (VmRSS, KiB) from the text of one /proc/<pid>/status; null when the text has no VmRSS line (the process has gone). */
export function parseVmRssKiB(statusText) {
  const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(String(statusText ?? ''));
  return m ? Number(m[1]) : null;
}

/** Issue #1819: the total resident memory in MiB (1 MiB = 1,048,576 B) of the processes whose VmRSS (KiB) was read; null when none was read. */
export function sumRssMb(rssKiBs) {
  const vals = (rssKiBs ?? []).filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  if (vals.length === 0) return null;
  return round2(vals.reduce((a, b) => a + b, 0) / 1024);
}

const OS_PTHREAD_WORKER = /pthread-worker|fl-pthread-/;

/** Issue #1819: the dedicated OS pthread workers (the engine's fl-pthread-<tid>, app/src/engine/pthread-worker.ts) of one browser context among Target.getTargets entries. */
export function countOsPthreadWorkers(targetInfos, browserContextId) {
  return (targetInfos ?? []).filter((t) => t?.type === 'worker'
    && t.browserContextId === browserContextId
    && (OS_PTHREAD_WORKER.test(String(t.url ?? '')) || OS_PTHREAD_WORKER.test(String(t.title ?? '')))).length;
}

function resolveModeNum(spec, key, softwareRenderer) {
  const suffixed = softwareRenderer ? `${key}Sw` : `${key}Gpu`;
  if (typeof spec[suffixed] === 'number') return spec[suffixed];
  if (typeof spec[key] === 'number') return spec[key];
  return null;
}

function evalMetric(group, name, value, spec, { softwareRenderer, cpuScale }) {
  const unit = spec.unit ?? '';
  const base = resolveModeNum(spec, 'baseline', softwareRenderer);
  const absMax = resolveModeNum(spec, 'absMax', softwareRenderer);
  const absMin = resolveModeNum(spec, 'absMin', softwareRenderer);
  const scale = spec.cpuScaled ? cpuScale : 1;

  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return {
      group,
      name,
      value: null,
      unit,
      baseline: base,
      budget: absMax !== null ? `<= ${absMax}` : absMin !== null ? `>= ${absMin}` : '-',
      ok: false,
      reason: 'missing/NaN metric',
    };
  }

  const reasons = [];
  const budgetParts = [];

  if (absMax !== null) {
    budgetParts.push(`<=${absMax}`);
    if (value > absMax) reasons.push(`exceeded hard ceiling (${round2(value)} > ${absMax} ${unit})`);
  }
  if (absMin !== null) {
    budgetParts.push(`>=${absMin}`);
    if (value < absMin) reasons.push(`below hard floor (${round2(value)} < ${absMin} ${unit})`);
  }
  if (base !== null && typeof spec.maxRatio === 'number') {
    const allowed = base * spec.maxRatio * scale;
    budgetParts.push(`<=${round2(allowed)} (${spec.maxRatio}x${spec.cpuScaled ? '*cpu' : ''})`);
    if (value > allowed) {
      reasons.push(`regressed vs baseline (${round2(value)} > ${round2(allowed)} ${unit}, scale=${scale})`);
    }
  }
  if (base !== null && typeof spec.minRatio === 'number') {
    const allowed = (base * spec.minRatio) / scale;
    budgetParts.push(`>=${round2(allowed)} (${spec.minRatio}x${spec.cpuScaled ? '/cpu' : ''})`);
    if (value < allowed) {
      reasons.push(`regressed vs baseline (${round2(value)} < ${round2(allowed)} ${unit}, scale=${scale})`);
    }
  }

  return {
    group,
    name,
    value: round2(value),
    unit,
    baseline: base,
    budget: budgetParts.join(' & ') || '-',
    ok: reasons.length === 0,
    reason: reasons.length > 0 ? reasons.join('; ') : null,
  };
}

/** Issue #1819: the p1 memory metrics the gate must always evaluate; a baseline without one of their entries, or without a ceiling for it, fails. */
const REQUIRED_P1_MEMORY = ['rssMb', 'engineMemoryBytes', 'osWorkerCount'];

/** Issue #1819: a metric has a ceiling when it sets an absolute maximum or a baseline with a maxRatio; without one no measured value can exceed it. */
function hasCeiling(spec) {
  const absolute = ['absMax', 'absMaxGpu', 'absMaxSw'].some((k) => typeof spec[k] === 'number');
  const relative = typeof spec.maxRatio === 'number' && ['baseline', 'baselineGpu', 'baselineSw'].some((k) => typeof spec[k] === 'number');
  return absolute || relative;
}

/**
 * Evaluates a complete L-105 perf-gate measurement payload against pinned baseline.json.
 * `measured` shape: { p1: {...}, p2: {...}, p3: {...}, hotInterpTop?: [...] }
 */
export function evaluatePerfReport(measured, baseline, { softwareRenderer = false, cpuScale = 1.0 } = {}) {
  const checks = [];
  for (const group of ['p1', 'p2', 'p3']) {
    const specs = baseline[group] ?? {};
    const vals = measured[group] ?? {};
    for (const [name, spec] of Object.entries(specs)) {
      const check = evalMetric(group, name, vals[name], spec, { softwareRenderer, cpuScale });
      if (group === 'p1' && REQUIRED_P1_MEMORY.includes(name) && !hasCeiling(spec)) {
        check.ok = false;
        check.reason = [check.reason, 'no ceiling (absMax, or baseline with maxRatio)'].filter(Boolean).join('; ');
      }
      checks.push(check);
    }
  }
  for (const name of REQUIRED_P1_MEMORY) {
    if (!(baseline.p1 && Object.hasOwn(baseline.p1, name))) {
      checks.push({ group: 'p1', name, value: null, unit: '', baseline: null, budget: '-', ok: false, reason: 'no baseline entry' });
    }
  }
  const failures = checks.filter((c) => !c.ok);
  const hotInterpTop = (measured.hotInterpTop ?? [])
    .filter((x) => x && x.va != null && (x.insns > 0 || x.calls > 0))
    .sort((a, b) => (b.insns ?? 0) - (a.insns ?? 0))
    .slice(0, 10);

  return {
    pass: failures.length === 0,
    softwareRenderer,
    cpuScale: round2(cpuScale),
    totalChecks: checks.length,
    passedChecks: checks.length - failures.length,
    failedChecks: failures.length,
    checks,
    failures,
    hotInterpTop,
  };
}

/** Formats the evaluation report into a crisp GitHub Actions Job Summary Markdown table. */
export function formatSummaryMarkdown(report, meta = {}) {
  const lines = [
    `## Tier-1 Performance Regression Gate (L-105): ${report.pass ? 'PASS' : 'FAIL'}`,
    '',
    `- **Renderer**: ${report.softwareRenderer ? 'software-2d (CI headless)' : 'webgl2-gpu'} | **CPU Scale**: \`${report.cpuScale}x\`${meta.calibMs != null ? ` (\`calibMs=${meta.calibMs}ms\`)` : ''} | **Checks**: **${report.passedChecks}/${report.totalChecks}** passed${meta.project ? ` | **P3 Project**: \`${meta.project}\`` : ''}`,
    '',
    '| Group | Metric | Measured | Baseline | Budget | Status |',
    '|---|---|---:|---:|---|---|',
  ];
  for (const c of report.checks) {
    const valStr = c.value === null ? 'missing' : `${c.value}${c.unit ? ` ${c.unit}` : ''}`;
    const baseStr = c.baseline === null ? '-' : `${c.baseline}${c.unit ? ` ${c.unit}` : ''}`;
    const status = c.ok ? 'PASS' : `FAIL (${c.reason})`;
    lines.push(`| ${c.group.toUpperCase()} | \`${c.name}\` | ${valStr} | ${baseStr} | ${c.budget} | ${status} |`);
  }
  if (report.hotInterpTop.length > 0) {
    lines.push('', '### Top Hot `ss-interp` Fallback VAs', '', '| Guest VA | Calls | Interpreted Insns |', '|---|---:|---:|');
    for (const h of report.hotInterpTop) {
      lines.push(`| \`${h.va}\` | ${h.calls} | ${h.insns} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function sanitizeDiagLine(line, maxLen = 240) {
  return String(line ?? '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/`{3,}/g, "'''")
    .replace(/`/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/** Formats boot timeout/error telemetry, pageLog, and engineLog into compact message + JSON + summary lines. */
export function formatBootTimeoutDiagnostic({ run = 1, elapsedMs = 0, tel = null, diag = null } = {}) {
  const rawTimeline = (diag && typeof diag.timeline === 'object' && diag.timeline)
    || (tel && typeof tel.timeline === 'object' && tel.timeline)
    || {};
  const timeline = {};
  for (const [k, v] of Object.entries(rawTimeline)) {
    timeline[k] = typeof v === 'number' && Number.isFinite(v) ? round2(v) : v;
  }
  const state = diag?.state ?? tel?.state ?? 'null';
  const error = diag?.error ? sanitizeDiagLine(diag.error, 400) : null;
  const exit = diag?.exit && typeof diag.exit === 'object'
    ? {
        reason: diag.exit.reason ?? null,
        code: diag.exit.code ?? null,
        message: diag.exit.message ? sanitizeDiagLine(diag.exit.message, 300) : '',
      }
    : null;
  const pageLog = Array.isArray(diag?.pageLog)
    ? diag.pageLog.slice(-20).map((l) => sanitizeDiagLine(l, 240)).filter(Boolean)
    : [];
  const engineLog = Array.isArray(diag?.engineLog)
    ? diag.engineLog.slice(-20).map((l) => sanitizeDiagLine(l, 240)).filter(Boolean)
    : [];
  const timelinePairs = Object.entries(timeline).map(([k, v]) => `${k}=${v}`);
  const timelineText = timelinePairs.length > 0 ? timelinePairs.join(', ') : '(empty)';

  const parts = [`boot run ${run} did not reach engine-idle (state=${state}, elapsed=${elapsedMs}ms, timeline=${timelineText})`];
  if (diag?.appMissing) parts.push(`appMissing=true readyState=${diag.readyState ?? 'unknown'}`);
  if (diag?.evalError) parts.push(`diagEvalError=${sanitizeDiagLine(diag.evalError, 160)}`);
  if (error) parts.push(`error=${error}`);
  if (exit) parts.push(`exit=${exit.reason ?? 'unknown'}(${exit.code ?? ''})${exit.message ? ` ${exit.message}` : ''}`);
  if (pageLog.length > 0) parts.push(`lastPageLog=${pageLog[pageLog.length - 1]}`);
  if (engineLog.length > 0) parts.push(`lastEngineLog=${engineLog[engineLog.length - 1]}`);

  const summaryLines = [
    `- **Boot Timeline**: \`${timelineText.slice(0, 350)}\``,
  ];
  if (error) summaryLines.push(`- **App Error**: \`${error.slice(0, 300)}\``);
  if (exit) {
    summaryLines.push(`- **Engine Exit**: \`${sanitizeDiagLine(`${exit.reason ?? 'unknown'} code=${exit.code ?? ''} ${exit.message}`, 300)}\``);
  }
  if (pageLog.length > 0) {
    summaryLines.push('- **pageLog tail**:', ...pageLog.slice(-8).map((l) => `  - \`${l.slice(0, 200)}\``));
  }
  if (engineLog.length > 0) {
    summaryLines.push('- **engineLog tail**:', ...engineLog.slice(-8).map((l) => `  - \`${l.slice(0, 200)}\``));
  }

  return {
    message: parts.join(' | '),
    diagnostics: {
      run,
      elapsedMs,
      state,
      appMissing: Boolean(diag?.appMissing),
      evalError: diag?.evalError ? sanitizeDiagLine(diag.evalError, 240) : null,
      timeline,
      error,
      exit,
      pageLog,
      engineLog,
    },
    summaryLines,
  };
}
