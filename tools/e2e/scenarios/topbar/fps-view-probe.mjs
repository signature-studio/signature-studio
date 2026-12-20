// topbar/fps-view-probe: a diagnosis of the View FPS item's number in the Frame Rate part's Misc child menu (the prerequisite of #2380; no number is asserted).
// The part is found at run time: the shown TQuickEditToolbarPanel parts, the bottom-right one first (the sum of the right and the bottom edges, largest first, as fps-route-survey);
// the first one whose right-click drop-down holds "Misc" is the Frame Rate part (none does: the first one, and the note says so). Its rectangle is the whole part (absoluteRect).
// A right click at its centre opens the drop-down; Down k times and ArrowRight open the child menu (the first k that opens one).
// ArrowDown moves the child's selection one item at a time: candidate m (1..16) is chosen with Down m times and Enter, and the part's picture is hashed before and after.
// A candidate that changes the picture is chosen again to restore it. With exactly one such candidate, viewFpsIndex=<m> is noted, View FPS is turned on and the picture is read each second for 75 s, then View FPS is turned off again.
// The notes hold each step's result and the engine's state at the end. ok is true when the probe runs to its end; a number that is not found is not a failure.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, newWindows, openLids, windowTable } from '../../lib/common.mjs';
import { memHas, pressNamed, stateOf, waitFor, windowsOf } from '../../lib/input.mjs';
import { sleep } from '../../lib/flow.mjs';
import { decodePngRgba } from '../../lib/perceptual.mjs';
import { regionHash } from '../../lib/picture.mjs';

const K_MAX = 12;
const M_MAX = 16;
const OBSERVE_SECONDS = 75; // longer than the page's 60 s rAF burst period
const PART_CLASS = 'TQuickEditToolbarPanel';
const rectNote = ({ x, y, w, h }) => `${w}x${h} at ${x},${y}`;
const centre = ({ x, y, w, h }) => ({ x: Math.floor(x + w / 2), y: Math.floor(y + h / 2) });

async function requireIdle(guest) {
  const state = await stateOf(guest);
  if (state !== 'engine-idle') throw new Error(`ゲスト停止: engine ${state}`);
}

async function settle(guest) {
  await sleep(600);
  await requireIdle(guest);
}

async function down(guest) {
  await pressNamed(guest, 'ArrowDown');
  await sleep(120);
}

/** the shown value parts (TQuickEditToolbarPanel) of the table with an area, the bottom-right one first (the sum of the right and the bottom edges, largest first) */
function valueParts(t) {
  const edge = (p) => p.rect.x + p.rect.w + p.rect.y + p.rect.h;
  return windowsOf(t)
    .filter((w) => w.cls === PART_CLASS && w.vis !== false && w.rect?.w > 0 && w.rect?.h > 0)
    .sort((a, b) => edge(b) - edge(a) || a.lid - b.lid);
}

async function openParent(guest, base, point) {
  await guest.rightClick(point.x, point.y);
  const parent = await waitFor(async () => (await newWindows(guest, base)).pops[0], 2500);
  await requireIdle(guest);
  return parent;
}

async function openChild(guest, base, parent, k) {
  for (let i = 0; i < k; i++) await down(guest);
  await pressNamed(guest, 'ArrowRight');
  const child = await waitFor(async () => (await newWindows(guest, base)).pops.find((w) => w.lid !== parent.lid), 2500);
  await requireIdle(guest);
  return child;
}

/** the Frame Rate part: the first of the parts (bottom-right first) whose drop-down holds "Misc"; when none does, the first part */
async function frameRatePart(guest, base, parts, notes) {
  for (const [i, part] of parts.entries()) {
    const drop = await openParent(guest, base, centre(part.rect));
    const misc = drop ? await memHas(guest, 'Misc') : false;
    await closeNew(guest, base);
    if (misc) {
      notes.push(`Misc の在る部品: 右下から ${i + 1} 件目 (${parts.length} 件中)`);
      return part;
    }
  }
  notes.push(`Misc の在る部品が無い: 右下の先頭 (lid ${parts[0].lid}) を使う`);
  return parts[0];
}

async function findRoute(guest, base, point, notes) {
  for (let k = 1; k <= K_MAX; k++) {
    const parent = await openParent(guest, base, point);
    if (!parent) {
      notes.push(`k=${k}: プルダウン無し`);
      continue;
    }
    if (k === 1) notes.push(`プルダウン ${rectNote(parent)}; メモリ文字列 Misc=${await memHas(guest, 'Misc')}, View FPS=${await memHas(guest, 'View FPS')}`);
    const child = await openChild(guest, base, parent, k);
    if ((await closeNew(guest, base)).length) throw new Error(`k=${k}: メニューを閉じられない`);
    if (child) {
      notes.push(`k=${k}: 子メニュー ${rectNote(child)}`);
      return k;
    }
  }
  notes.push(`k=1..${K_MAX}: 子メニュー無し`);
  return null;
}

// Clip the displayed image to the live guest rectangle; do not transfer a full 4K frame on each sample.
async function pixelHash(guest, page, rect) {
  const desk = await guest.desk();
  const sx = desk.w / desk.gw, sy = desk.h / desk.gh;
  const clip = { x: desk.x + rect.x * sx, y: desk.y + rect.y * sy, width: rect.w * sx, height: rect.h * sy };
  const { width, height, rgba } = decodePngRgba(await page.screenshot({ clip, scale: 'css' }));
  return regionHash({ w: width, h: height, stride: width * 4, bytes: rgba }, { x: 0, y: 0, w: width, h: height });
}

async function choose(guest, page, base, point, k, m, notes) {
  const parent = await openParent(guest, base, point);
  const child = parent && await openChild(guest, base, parent, k);
  if (!child) throw new Error(`k=${k}: 子メニューを開き直せない`);

  // Down selects #1, then advances one item at a time. Do not activate a
  // wrapped (or unchanged) selection under a second candidate number.
  const seen = new Set();
  for (let i = 1; i <= m; i++) {
    await down(guest);
    const selected = await pixelHash(guest, page, child);
    if (seen.has(selected)) {
      await requireIdle(guest);
      if ((await closeNew(guest, base)).length) throw new Error('メニューを閉じられない');
      return null;
    }
    seen.add(selected);
  }

  const pressedAt = performance.now();
  await pressNamed(guest, 'Enter');
  const closed = await waitFor(async () => (await newWindows(guest, base)).pops.length === 0, 5000);
  await requireIdle(guest);
  if (!closed) throw new Error('Enter の後もメニューが開いている');
  const { others } = await newWindows(guest, base);
  if (others.length) {
    notes.push(`Enter で開いた窓 ${others.length} 件 (${others.map((w) => w.cls).join(', ')}) を閉じた`);
    if ((await closeNew(guest, base)).length) throw new Error('Enter で開いた窓を閉じられない');
  }
  return pressedAt;
}

export default defineScenario({
  id: 'topbar/fps-view-probe',
  covers: [],
  displays: ['4k-dpr1'],
  async run({ guest, page }) {
    const notes = [];
    let base, ok = false, step = '探索準備';
    try {
      base = await openLids(guest);
      const parts = valueParts(await windowTable(guest));
      if (parts.length === 0) throw new Error('値の部品 (TQuickEditToolbarPanel) がウィンドウ一覧にない');
      step = 'Frame Rate の部品';
      const part = await frameRatePart(guest, base, parts, notes);
      const rect = part.rect;
      const point = centre(rect);
      const partHash = () => pixelHash(guest, page, rect);
      notes.push(`Frame Rate の部品 lid ${part.lid} ${rectNote(rect)}; 右クリック ${point.x},${point.y}`);
      step = 'Misc ルート探索';
      const k = await findRoute(guest, base, point, notes);
      await settle(guest);
      const changed = [];
      for (let m = 1; k !== null && m <= M_MAX; m++) {
        step = `m=${m} 選択`;
        const before = await partHash();
        if (await choose(guest, page, base, point, k, m, notes) === null) {
          notes.push(`m=${m}..${M_MAX}: 選択が循環または停止したため対象外`);
          break;
        }
        await settle(guest);
        const after = await partHash();
        if (after === before) continue;
        changed.push(m);
        notes.push(`m=${m}: 画素ハッシュ ${before} → ${after}`);
        step = `m=${m} 復元`;
        if (await choose(guest, page, base, point, k, m, notes) === null) throw new Error('同じ項目を選び直せない');
        await settle(guest);
        notes.push(`m=${m}: 再選択後に画素が元に戻った=${await partHash() === before}`);
      }

      if (changed.length !== 1) {
        notes.push(`変化した候補 ${changed.length} 件${changed.length ? ` (${changed.join(', ')})` : ''}; View FPS の番号は未確定`);
      } else {
        const [m] = changed;
        notes.push(`viewFpsIndex=${m}`);
        step = `m=${m} View FPS を有効化`;
        const before = await partHash();
        const pressedAt = await choose(guest, page, base, point, k, m, notes);
        if (pressedAt === null) throw new Error('View FPS を選び直せない');
        await settle(guest);
        const enabled = await partHash();
        step = `m=${m} View FPS を観測`;
        let changedAt = null;
        for (let second = 1; second <= OBSERVE_SECONDS; second++) {
          const wait = pressedAt + second * 1000 - performance.now();
          if (wait > 0) await sleep(wait);
          await requireIdle(guest);
          const sampledAt = performance.now();
          if (await partHash() !== enabled) {
            changedAt = (sampledAt - pressedAt) / 1000;
            break;
          }
        }
        notes.push(changedAt === null ? 'View FPS: 変化無し（75 秒）' : `View FPS: 有効化から ${changedAt.toFixed(1)} 秒で画素が変化`);
        step = `m=${m} View FPS を無効化`;
        if (await choose(guest, page, base, point, k, m, notes) === null) throw new Error('View FPS を選び直せない');
        await settle(guest);
        notes.push(`View FPS: 無効化後に画素が元に戻った=${await partHash() === before}`);
      }
      ok = true;
    } catch (e) {
      notes.push(`${step}で打ち切り: ${String(e?.message ?? e).slice(0, 300)}`);
    }
    let engineState = await stateOf(guest).catch(() => null);
    if (base && !ok && engineState === 'engine-idle') {
      await closeNew(guest, base).catch((e) => notes.push(`後処理: ${String(e?.message ?? e).slice(0, 300)}`));
      engineState = await stateOf(guest).catch(() => null);
    }
    notes.push(`engine ${engineState}; engine-idle ${engineState === 'engine-idle'}`);
    return { ok, engineState, notes };
  },
});
