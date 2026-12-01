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
      checks.push(evalMetric(group, name, vals[name], spec, { softwareRenderer, cpuScale }));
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
