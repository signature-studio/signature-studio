#!/usr/bin/env node
// Issue #3402: tabulates the report lines that tools/plugin-run/topbar-values.mjs logs (read from stdin). It only reads them; no value is changed.
// Usage: node tools/plugin-run/topbar-values.mjs > .tmp-3402/values.log; node tools/plugin-run/topbar-tabulate.mjs < .tmp-3402/values.log
import fs from 'node:fs';

const reports = { fps: [], cpu: [] };
for (const line of fs.readFileSync(0, 'utf8').split('\n')) {
  const m = /^topbar-3402 report (\{.*\})$/.exec(line);
  if (m) {
    const e = JSON.parse(m[1]);
    reports[e.run]?.push(e);
  }
}

const cell = (v) => (v === null || v === undefined ? 'null' : String(v));
const hex = (v) => (typeof v === 'number' ? `0x${v.toString(16)}` : cell(v));
const ms = (v) => v.toFixed(1);

// View FPS: the counter (count), the display mode, the label address and the caption, at each idle report.
function frameRate(events) {
  const rows = [];
  let sent = null;
  let prevCount = null;
  const tally = { idle: 0, noSend: 0, countEqualsSent: 0, countDiffersFromSent: 0, modeZero: 0, countChangedModeZero: 0, countChangedModeOne: 0 };
  for (const e of events) {
    if ('send' in e) {
      sent = e.send;
      rows.push({ kind: 'send', at: e.at, sent });
    } else if ('enabled' in e) {
      rows.push({ kind: 'label', at: e.at, sent, enabled: e.enabled, caption: e.caption });
    } else if (e.frameRate) {
      const f = e.frameRate;
      tally.idle++;
      if (sent === null) tally.noSend++;
      else if (f.count === sent) tally.countEqualsSent++;
      else tally.countDiffersFromSent++;
      if (f.mode === 0) tally.modeZero++;
      if (prevCount !== null && f.count !== prevCount) tally[f.mode === 0 ? 'countChangedModeZero' : 'countChangedModeOne']++;
      prevCount = f.count;
      const key = `${f.count}|${f.mode}|${f.label}|${f.caption}`;
      const last = rows.at(-1);
      if (last?.kind === 'idle' && last.key === key) {
        last.to = e.n;
        last.reports++;
      } else {
        rows.push({ kind: 'idle', key, from: e.n, to: e.n, at: e.at, sent, f, reports: 1 });
      }
    }
  }
  const out = ['| 種別 | n（から） | n（まで） | at (ms) | 直前の送信値 | count | mode | label | caption | 報告数 |', '|---|---|---|---|---|---|---|---|---|---|'];
  for (const r of rows) {
    if (r.kind === 'send') out.push(`| send | | | ${ms(r.at)} | ${cell(r.sent)} | | | | | |`);
    else if (r.kind === 'label') out.push(`| label | | | ${ms(r.at)} | ${cell(r.sent)} | | | enabled=${r.enabled} | ${cell(r.caption)} | |`);
    else out.push(`| idle | ${r.from} | ${r.to} | ${ms(r.at)} | ${cell(r.sent)} | ${cell(r.f.count)} | ${cell(r.f.mode)} | ${hex(r.f.label)} | ${cell(r.f.caption)} | ${r.reports} |`);
  }
  return { table: out.join('\n'), tally };
}

// CPU Load: the history's write position (next), the newest sample and the gauge caption. Consecutive idle reports with equal values form one segment.
function cpuLoad(events) {
  const idles = events.filter((e) => e.cpuLoad);
  const segments = [];
  for (const e of idles) {
    const c = e.cpuLoad;
    const key = `${c.count}|${c.next}|${c.sample}|${c.caption}`;
    const last = segments.at(-1);
    if (last && last.key === key) {
      last.to = e.n;
      last.atTo = e.at;
      last.reports++;
    } else {
      segments.push({ key, from: e.n, to: e.n, atFrom: e.at, atTo: e.at, reports: 1, c });
    }
  }
  const seg = ['| n（から） | n（まで） | at（から, ms） | at（まで, ms） | 報告数 | count | next | sample | caption |', '|---|---|---|---|---|---|---|---|---|'];
  for (const s of segments) {
    seg.push(`| ${s.from} | ${s.to} | ${ms(s.atFrom)} | ${ms(s.atTo)} | ${s.reports} | ${cell(s.c.count)} | ${cell(s.c.next)} | ${cell(s.c.sample)} | ${cell(s.c.caption)} |`);
  }

  // Between two consecutive idle reports: did next move, did the caption change?
  const pair = { nextMoved_captionMoved: 0, nextMoved_captionSame: 0, nextSame_captionMoved: 0, nextSame_captionSame: 0 };
  const nextMovedNoCaption = [];
  const captionMovedNoNext = [];
  for (let i = 1; i < idles.length; i++) {
    const a = idles[i - 1].cpuLoad;
    const b = idles[i].cpuLoad;
    const moved = a.next !== b.next;
    const captionMoved = a.caption !== b.caption;
    pair[`${moved ? 'nextMoved' : 'nextSame'}_${captionMoved ? 'captionMoved' : 'captionSame'}`]++;
    if (moved && !captionMoved) nextMovedNoCaption.push(`${idles[i].n} (next ${a.next}→${b.next}, sample ${b.sample}, caption ${b.caption})`);
    if (!moved && captionMoved) captionMovedNoNext.push(`${idles[i].n} (next ${b.next}, caption ${a.caption}→${b.caption}, sample ${b.sample})`);
  }

  // Is there one height H with caption = round(sample * 100 / H) for the rows? (ss_hle_cpu_load_caption: pct = (unsigned)(sample * 100 / height + 0.5))
  // For a caption p: p - 0.5 <= sample * 100 / H < p + 0.5, so lo < H <= hi. Only rows with a caption and a sample are used.
  const heightRange = (rows) => {
    let lo = 0;
    let hi = Infinity;
    let used = 0;
    for (const r of rows) {
      const p = r.caption === null ? null : Number(r.caption.replace('%', ''));
      if (p === null || r.sample === null) continue;
      used++;
      lo = Math.max(lo, (r.sample * 100) / (p + 0.5));
      if (p >= 1) hi = Math.min(hi, (r.sample * 100) / (p - 0.5));
    }
    return { used, lo, hi, feasible: lo < hi };
  };
  const all = idles.map((e) => e.cpuLoad);
  const captionMovedRows = idles.filter((e, i) => i > 0 && idles[i - 1].cpuLoad.caption !== e.cpuLoad.caption).map((e) => e.cpuLoad);
  const captions = new Map();
  for (const e of idles) captions.set(e.cpuLoad.caption, (captions.get(e.cpuLoad.caption) ?? 0) + 1);

  return {
    segments: seg.join('\n'),
    segmentCount: segments.length,
    idleReports: idles.length,
    pair,
    nextMovedNoCaption,
    captionMovedNoNext,
    captions: [...captions].map(([c, n]) => `${cell(c)}: ${n}`).join(', '),
    heightAll: heightRange(all),
    heightCaptionMoved: heightRange(captionMovedRows),
  };
}

for (const run of ['fps', 'cpu']) {
  const events = reports[run];
  if (!events.length) continue;
  if (run === 'fps') {
    const r = frameRate(events);
    console.log(`## fps run: frame rate (idle reports: ${r.tally.idle})\n`);
    console.log(`count が直前の送信値と一致した報告: ${r.tally.countEqualsSent}、一致しない報告: ${r.tally.countDiffersFromSent}、送信前: ${r.tally.noSend}`);
    console.log(`mode 0 の報告: ${r.tally.modeZero}、その中で直前の報告から count が変わった数: ${r.tally.countChangedModeZero}`);
    console.log(`mode 1 で直前の報告から count が変わった数: ${r.tally.countChangedModeOne}\n`);
    console.log(r.table + '\n');
  } else {
    const r = cpuLoad(events);
    console.log(`## cpu run: CPU Load (idle reports with cpuLoad: ${r.idleReports}, segments: ${r.segmentCount})\n`);
    console.log(r.segments + '\n');
    console.log(`連続する報告の組: next 変化・caption 変化 = ${JSON.stringify(r.pair)}`);
    console.log(`next が変わったのに caption が変わらなかった報告（先頭 20 件、計 ${r.nextMovedNoCaption.length}）:`);
    for (const x of r.nextMovedNoCaption.slice(0, 20)) console.log(`  ${x}`);
    console.log(`caption が変わったのに next が変わらなかった報告（先頭 20 件、計 ${r.captionMovedNoNext.length}）:`);
    for (const x of r.captionMovedNoNext.slice(0, 20)) console.log(`  ${x}`);
    console.log(`caption の値の出現回数（全報告）: ${r.captions}`);
    const h = (x) => (x.used === 0 ? 'no rows' : `rows=${x.used}, lo=${x.lo}, hi=${x.hi}, feasible=${x.feasible}`);
    console.log(`高さ H の整合（全報告）: ${h(r.heightAll)}`);
    console.log(`高さ H の整合（caption が変わった報告）: ${h(r.heightCaptionMoved)}`);
  }
}
