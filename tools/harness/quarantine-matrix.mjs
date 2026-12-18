#!/usr/bin/env node
// tools/harness/quarantine-matrix.mjs [--areas CSV] [--displays CSV]
// Builds the sharded E2E quarantine matrix JSON for quarantine.yml (E2E-03, E2E-11).
// Heavy areas are sharded deterministically with `--shard i/N` so every shard fits inside its budget.
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const AREA_SHARDS = Object.freeze({
  page: 1,
  input: 2,
  file: 1,
  menus: 4,
  windows: 2,
  audio: 1,
  settings: 2,
  plugins: 3,
  topbar: 1,
  resilience: 1,
  visual: 2,
  perf: 1,
  delivery: 1,
});

export const DEFAULT_DISPLAYS = '4k-dpr1,4k-dpr2,4k-random,dpr:1.25';
const DISPLAY_TOKEN_RE = /^(?:4k-dpr1|4k-dpr2|4k-random|dpr:[0-9]+(?:\.[0-9]+)?)$/;

export function buildQuarantineMatrix({ areas = 'all', displays = DEFAULT_DISPLAYS } = {}) {
  const rawAreas = String(areas || 'all').trim();
  const selectedAreas =
    !rawAreas || rawAreas.toLowerCase() === 'all'
      ? Object.keys(AREA_SHARDS)
      : rawAreas
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
  if (selectedAreas.length === 0) throw new Error('quarantine-matrix: no areas selected');
  for (const a of selectedAreas) {
    if (!Object.hasOwn(AREA_SHARDS, a)) throw new Error(`quarantine-matrix: unknown area '${a}'`);
  }

  const rawDisplays = String(displays || DEFAULT_DISPLAYS).trim();
  const displayList = rawDisplays
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (displayList.length === 0) throw new Error('quarantine-matrix: no displays selected');
  for (const d of displayList) {
    if (!DISPLAY_TOKEN_RE.test(d)) throw new Error(`quarantine-matrix: invalid display '${d}'`);
  }
  const displaysArg = displayList.join(',');

  const include = [];
  for (const area of selectedAreas) {
    const total = AREA_SHARDS[area];
    for (let i = 1; i <= total; i += 1) {
      const shard = `${i}/${total}`;
      const label = total > 1 ? `${area}-${i}of${total}` : area;
      include.push({
        area,
        shard,
        label,
        displays: displaysArg,
      });
    }
  }
  return { include };
}

function main(argv) {
  let areas = process.env.QUARANTINE_AREAS || 'all';
  let displays = process.env.QUARANTINE_DISPLAYS || DEFAULT_DISPLAYS;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--areas' && argv[i + 1] != null) areas = argv[++i];
    else if (argv[i] === '--displays' && argv[i + 1] != null) displays = argv[++i];
  }
  const matrix = buildQuarantineMatrix({ areas, displays });
  const json = JSON.stringify(matrix);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${json}\n`, 'utf8');
  }
  process.stdout.write(`${json}\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
