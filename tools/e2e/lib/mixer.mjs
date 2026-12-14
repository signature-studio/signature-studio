// Mixer checks measured at 4k-dpr1, relative to the Mixer or the popup, in guest px.
import fs from 'node:fs';
import path from 'node:path';
import { encodeFlp, EV_NEW_PLUGIN, EV_PLUGIN_NAME, EV_PLUGIN_PARAMS, EV_SLOT, EV_SLOT_IDX, nameData, PLUGIN_KIND_NATIVE } from '../../plugin-run/flp.mjs';
import { diff, playStop, snap, soundOn } from './audio.mjs';
import { openLids, POPUP, waitGone, waitTable, windowTable } from './common.mjs';
import { openDataFile } from './file.mjs';
import { sleep } from './flow.mjs';
import { activeId, charKey, ensureMixer, findWin, fkeyPress, markSeq, typeText, waitFor, windowsOf } from './input.mjs';
import { pickerPulseTarget, pickerSearchWidth, pickerTileLayout, pickerUndimmedTarget } from './picker-picture.mjs';
import { done, MIXER, mixerInsert, presented, presentedHash } from './windows.mjs';

const EFFECT = 'Fruity Balance';
const TIMEOUT = 5000;
const PICKER_MS = 15000;
const KEY_SETTLE_MS = 4000;
const MAX_PICKER_SESSIONS = 2;
const MAX_DBLCLICK_ATTEMPTS = 2;
const MAX_TOTAL_DBLCLICKS = 3;

// ss_input.c enforces DOUBLE_CLICK_MS = 500 ms between down1 and down2.
// Cap inter-event waits before down2 well inside 500 ms so Worker INLINE_GIVEUP_MS
// (150 ms) x 2 + IPC never pushes down2 past 500 ms under software-CI load.
export const DBLCLICK_DOWN2_CAP_MS = 180;
export const DBLCLICK_PHASE_CAP_MS = 90;
export const DBLCLICK_VALID_MS = 450;

export function dblclickPhaseWaitMs(phaseIndex, elapsedMs) {
  if (phaseIndex >= 3) return TIMEOUT;
  if (phaseIndex === 2) return DBLCLICK_PHASE_CAP_MS;
  const remaining = Math.max(0, DBLCLICK_DOWN2_CAP_MS - Math.max(0, elapsedMs));
  return Math.min(DBLCLICK_PHASE_CAP_MS, remaining);
}

export function classifyKeyDelivery(downState, upState) {
  const fmt = (p, s) => {
    if (!s) return `${p}:err`;
    if (s.skipped) return `${p}:skip`;
    if (s.ok && s.dropped === 0) return `${p}:ok`;
    if (s.dropped > 0) return `${p}:drop(${s.dropped})`;
    return `${p}:to(${s.pending > 0 ? `p${s.pending}` : s.count})`;
  };
  const ok = Boolean(downState?.ok && upState?.ok && downState.dropped === 0 && upState.dropped === 0);
  const focusLost = Boolean(downState && !downState.ok && downState.count === 0 && downState.dropped === 0);
  const trapped = Boolean((downState?.pending ?? 0) > 0 || (upState?.pending ?? 0) > 0);
  return { ok, focusLost, trapped, diag: `${fmt('d', downState)}/${fmt('u', upState)}` };
}

// Pure typing recovery decision: focus loss is ALWAYS a hard failure so any
// regression in product focus restoration (app/src/input/pointer.ts decision 0260)
// fails the gate immediately. Only a confirmed Worker driver.queue trap
// (pending > 0) may trigger a single clean F8 Escape + drain + reopen recovery.
export function decideTypingAction({ drew, keyRes, session, maxSessions = MAX_PICKER_SESSIONS }) {
  if (drew) return 'next';
  if (!keyRes || keyRes.focusLost || keyRes.ok) return 'fail';
  if (keyRes.trapped && session + 1 < maxSessions) return 'reopen';
  return 'fail';
}

export function evaluateDblclickRecords(records, maxValidMs = DBLCLICK_VALID_MS) {
  if (!Array.isArray(records)) {
    return { text: 'err', ordered: false, injDt: null, valid: false, stalled: true, pendingCount: 0, droppedCount: 0, reason: 'error' };
  }
  const pendingCount = records.filter((r) => r.tInject === null && r.dropped === null).length;
  const droppedCount = records.filter((r) => r.dropped !== null).length;
  const base = records.find((r) => r.tInject !== null)?.tInject;
  const text = base === undefined
    ? (records.length ? `pend(${records.length})` : 'none')
    : records.map((r) => `${r.desc.includes(' down ') ? 'd' : 'u'}:${r.dropped !== null ? 'drop' : r.tInject === null ? 'pend' : `${Math.round(r.tInject - base)}ms`}`).join(',');
  if (records.length !== 4) {
    return { text, ordered: false, injDt: null, valid: false, stalled: true, pendingCount, droppedCount, reason: droppedCount > 0 ? 'dropped' : pendingCount > 0 ? 'pending' : 'incomplete' };
  }
  if (droppedCount > 0) {
    return { text, ordered: false, injDt: null, valid: false, stalled: true, pendingCount, droppedCount, reason: 'dropped' };
  }
  if (pendingCount > 0) {
    return { text, ordered: false, injDt: null, valid: false, stalled: true, pendingCount, droppedCount, reason: 'pending' };
  }
  const expectedKinds = records[0].desc.includes(' down ')
    && records[1].desc.includes(' up ')
    && records[2].desc.includes(' down ')
    && records[3].desc.includes(' up ');
  const ts = records.map((r) => r.tInject);
  const ordered = expectedKinds && ts.every((t) => typeof t === 'number') && ts[0] <= ts[1] && ts[1] <= ts[2] && ts[2] <= ts[3];
  const injDt = ordered ? Math.round(ts[2] - ts[0]) : null;
  if (!ordered) {
    return { text, ordered: false, injDt: null, valid: false, stalled: true, pendingCount, droppedCount, reason: 'reordered' };
  }
  const valid = injDt >= 0 && injDt <= maxValidMs;
  return { text, ordered: true, injDt, valid, stalled: !valid, pendingCount: 0, droppedCount: 0, reason: valid ? 'ok' : 'slow' };
}

export function decideDblclickAction({
  closed,
  meta,
  attempt,
  maxAttempts = MAX_DBLCLICK_ATTEMPTS,
  session,
  maxSessions = MAX_PICKER_SESSIONS,
  totalDeliveries = attempt + 1,
  maxTotalDeliveries = MAX_TOTAL_DBLCLICKS,
}) {
  if (closed) return 'done';
  // Never retry or reopen after a genuinely valid ordered double-click inside
  // DOUBLE_CLICK_MS so real product regressions cannot be masked.
  if (!meta?.stalled || totalDeliveries >= maxTotalDeliveries) return 'fail';
  if ((meta.pendingCount ?? 0) > 0) return session + 1 < maxSessions ? 'reopen' : 'fail';
  if (attempt + 1 < maxAttempts) return 'retry';
  return session + 1 < maxSessions ? 'reopen' : 'fail';
}

// A one-effect project makes the editor and Delete checks independent of the
// menu's ability to add an effect. Open it through the normal OPFS dialog.
function insertProject() {
  const event = (id, hex) => ({ id, data: Buffer.from(hex, 'hex') });
  const descriptor = Buffer.alloc(52);
  descriptor.writeUInt32LE(1, 0); // Insert 1, slot 0 (the first FX slot).
  descriptor.writeUInt32LE(PLUGIN_KIND_NATIVE, 8);
  descriptor.writeUInt32LE(320, 16);
  descriptor.writeUInt32LE(100, 36); // editor position
  descriptor.writeUInt32LE(100, 40);
  return encodeFlp({
    head: Buffer.from('464c686406000000000001006000464c647400000000', 'hex'),
    tail: Buffer.alloc(0),
    events: [
      { id: 199, data: Buffer.from('24.2.99.4720\0') },
      event(EV_SLOT, '000000000c00000000000000'), // Master
      event(EV_SLOT_IDX, '0000'), event(147, '00000000'),
      event(EV_SLOT, '000000004c00000000000000'), // Insert 1
      { id: EV_PLUGIN_NAME, data: nameData(EFFECT) },
      { id: EV_NEW_PLUGIN, data: descriptor },
      event(EV_PLUGIN_PARAMS, '0000000000010000'), // unity gain, centered pan
      event(EV_SLOT_IDX, '0000'), event(147, '00000000'),
    ],
  });
}

async function frontMixer(guest) {
  // The Playlist can cover a Mixer that is still marked visible in the table.
  // These scenarios use their own page, so F12 can reset the window stack.
  await guest.focusDesktop();
  await fkeyPress(guest, 12);
  const hidden = await waitTable(guest, async (t) => !t.children.some((w) => w.vis && w.cls === MIXER), TIMEOUT);
  if (!hidden) throw new Error('F12 did not hide the Mixer');
  const mixer = await ensureMixer(guest);
  if (!mixer?.rect) throw new Error('F9 did not show the Mixer');
  return mixer.rect;
}

async function fixtureMixer(ctx) {
  const { guest, repo } = ctx;
  const dir = fs.mkdtempSync(path.join(repo, '.tmp-e2e-mixer-'));
  const file = path.join(dir, 'mixer-insert.flp');
  try {
    fs.writeFileSync(file, insertProject());
    const opened = await openDataFile(ctx, file, 20000);
    if (!opened.opened || opened.problemsAnswers !== 0) throw new Error(`Mixer fixture did not open cleanly: ${JSON.stringify(opened)}`);
  } finally {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(dir);
  }
  const mx = await frontMixer(guest);
  await mixerInsert(guest, 0);
  const selected = await waitTable(guest, async (t) => t.children.some((w) => w.vis && w.cls === MIXER && w.text === 'Mixer - Insert 1'), TIMEOUT);
  if (!selected) throw new Error('Mixer did not select Insert 1');
  return mx;
}

// The FX panel is right-aligned. Slot 1/2 have centers at y=70/90;
// the triangle opens the menu and the label opens the effect editor.
const slotY = (mx, slot) => mx.y + (slot === 1 ? 70 : 90);
const slotX = (mx, inset) => mx.x + mx.w - inset;
const editorIn = (t) => findWin(t, (w) => w.vis && w.cls === 'TPluginForm' && w.label.startsWith(EFFECT) && w.label.includes('(Insert 1)'));
const waitEditor = (guest) => waitTable(guest, async (t) => editorIn(t), TIMEOUT);

async function escapeEditor(guest, editor, ms = TIMEOUT) {
  await guest.focusDesktop();
  await guest.escape();
  return Boolean(await waitTable(guest, async (t) => !findWin(t, (w) => w.lid === editor.lid && w.vis), ms));
}

export async function mixerInsertEditor(ctx, close) {
  const { guest } = ctx;
  const mx = await fixtureMixer(ctx);
  const existing = editorIn(await windowTable(guest));
  if (existing) return done(false, { existing }, ['The fixture editor was already visible before clicking Slot 1']);
  const x = slotX(mx, 185), y = slotY(mx, 1);
  // Escape uses a single click to establish its own precondition. A double-click
  // regression must not suppress the independent close assertion.
  if (close) await guest.click(x, y);
  else await guest.dblclick(x, y);
  const editor = await waitEditor(guest);
  if (!editor) return done(false, { x, y }, [`Insert 1 Slot 1 ${close ? 'click' : 'double-click'} did not leave the ${EFFECT} editor visible`]);
  if (!close) {
    // A flash after the first click is not an open window after the double-click.
    await sleep(500);
    const visible = editorIn(await windowTable(guest))?.lid === editor.lid;
    return done(visible, { editor, visible }, [`Slot 1 double-click left ${editor.label} visible ${visible}`]);
  }
  const closed = await escapeEditor(guest, editor);
  return done(closed, { editor, closed }, [`Escape ${closed ? 'closed' : 'did not close'} ${editor.label}`]);
}

async function slotMenu(guest, mx, slot) {
  const base = await openLids(guest);
  await guest.click(slotX(mx, 218), slotY(mx, slot));
  return waitTable(guest, async (t) => t.top.find((w) => w.cls === POPUP && !base.has(w.lid)), TIMEOUT);
}

async function slotLabelHash(guest, mx, slot) {
  // Exclude the arrow, enable LED and mix knob. The pointer must not hover the row.
  await guest.move(await guest.pointAt(slotX(mx, 290), mx.y + 15));
  await sleep(300);
  return presentedHash(guest, { x: slotX(mx, 206), y: slotY(mx, slot) - 6, w: 110, h: 12 });
}

// Slot 2's menu > More plugins... > Select effect plugin > Fruity Balance (double-click). Found by name so adding or recategorizing other effects cannot shift the target.
async function chooseEffect(guest, mx) {
  const picker = await slotMenu(guest, mx, 2);
  if (!picker) return { ok: false, reason: 'Slot 2 did not show the effect menu' };
  await guest.click(picker.x + 58, picker.y + 10); // More plugins...
  const chooser = await waitTable(guest, async (t) => t.top.find((w) => w.cls === 'TPluginListForm' && w.title === 'Select effect plugin'), TIMEOUT);
  if (!chooser) return { ok: false, reason: 'The slot menu did not open the effect chooser' };
  await guest.click(chooser.x + 231, chooser.y + chooser.h - 29);
  await typeText(guest, 'fruity balance');
  await guest.dblclick(chooser.x + 80, chooser.y + 65);
  if (!await waitGone(guest, [chooser.lid, picker.lid], TIMEOUT)) return { ok: false, reason: 'The effect chooser did not accept the selection' };
  return { ok: true };
}

export async function mixerFxSlot(ctx) {
  const { guest } = ctx;
  const mx = await fixtureMixer(ctx);
  const empty = await slotLabelHash(guest, mx, 2);
  const chosen = await chooseEffect(guest, mx);
  if (!chosen.ok) return done(false, {}, [chosen.reason]);
  const editor = await waitEditor(guest);
  if (editor && !await escapeEditor(guest, editor)) return done(false, { editor }, ['The editor obscured the desk after the effect was added']);
  const added = Boolean(editor && empty !== await slotLabelHash(guest, mx, 2));

  // Check Delete independently on the fixture's populated slot even if Add failed.
  const filled = await slotLabelHash(guest, mx, 1);
  const mark = (await guest.ev('window.__app.engineLog().length')) ?? 0;
  const menu = await slotMenu(guest, mx, 1);
  if (!menu) return done(false, { added }, ['Slot 1 did not show the effect menu']);
  await guest.click(menu.x + 46, menu.y + 32); // Delete...
  const confirm = await waitTable(guest, async (t) => t.top.find((w) => w.cls === 'TMsgForm' && w.title === 'Confirm'), TIMEOUT);
  if (!confirm) return done(false, { added }, ['Delete did not show the confirmation dialog']);
  await guest.click(confirm.x + 234, confirm.y + 193);
  const closed = await waitGone(guest, [confirm.lid, menu.lid], TIMEOUT);
  const removed = Boolean(closed && await waitFor(async () => filled !== await slotLabelHash(guest, mx, 1), TIMEOUT));
  const diag = removed ? [] : await guest.ev(`window.__app.engineLog().slice(${mark}).filter(l => l.includes('(delete) effect.fst')).slice(-2)`);
  return done(added && removed, { added, removed }, [...diag,
    `Slot 2: ${EFFECT} opened and label changed ${added}; Slot 1: label changed after Delete ${removed}`]);
}

// Issue #1847: an effect chosen for an empty Mixer FX slot is inserted by both routes. (a) Insert 1 > Slot 2 > More plugins... > Select effect plugin.
// (b) Insert 2 selected, then the plugin list (F8, TPlugListForm): the search finds Fruity Balance, which is double-clicked on its row.
const editorOf = (insert) => (t) => findWin(t, (w) => w.vis && w.cls === 'TPluginForm' && w.label.startsWith(EFFECT) && w.label.includes(`(Insert ${insert})`));
const waitEditorOf = (guest, insert, ms = TIMEOUT) => waitTable(guest, async (t) => editorOf(insert)(t), ms);

async function chooserRoute(guest, mx) {
  const empty = await slotLabelHash(guest, mx, 2);
  const chosen = await chooseEffect(guest, mx);
  if (!chosen.ok) return { ok: false, notes: [`(a) ${chosen.reason}`] };
  const editor = await waitEditorOf(guest, 1);
  const closed = editor ? await escapeEditor(guest, editor) : false;
  const changed = Boolean(editor) && empty !== await slotLabelHash(guest, mx, 2);
  return { ok: changed && closed, notes: [`(a) Insert 1 Slot 2 > More plugins... > Select effect plugin: editor opened ${Boolean(editor)}, closed ${closed}, label changed ${changed}`] };
}

async function waitPickerTiles(guest, area, before) {
  let last = null, stillSince = 0;
  return waitFor(async () => {
    const pic = await presented(guest, area);
    const layout = pickerTileLayout(pic);
    if (layout !== last) {
      last = layout;
      stillSince = Date.now();
    }
    return layout && layout !== before && Date.now() - stillSince >= 600 ? { layout, pic } : null;
  }, PICKER_MS);
}

// Poll only records created after `mark` every 2 ms rather than global
// latency.pending (which can stay > 0 when an earlier coalesced move completes
// inline), returning structured counts so callers can distinguish focus loss
// (count === 0) from Worker driver.queue trapping (pending > 0).
async function waitRecordsState(page, mark, minCount = 1, ms = TIMEOUT, descPrefix = null) {
  return page.evaluate(({ m, min, limit, prefix }) => new Promise((resolve) => {
    const t0 = performance.now();
    const snap = () => {
      const all = window.__app?.latency?.records ?? [];
      const rs = all.filter((r) => r.seq > m && (prefix === null || r.desc.startsWith(prefix)));
      const pending = rs.filter((r) => r.tIdle === null && r.dropped === null).length;
      const dropped = rs.filter((r) => r.dropped !== null).length;
      return { ok: rs.length >= min && pending === 0, count: rs.length, pending, dropped };
    };
    const check = () => {
      const s = snap();
      if (s.ok || performance.now() - t0 >= limit) return resolve(s);
      setTimeout(check, 2);
    };
    check();
  }), { m: mark, min: minCount, limit: ms, prefix: descPrefix });
}

// Send one lowercase search character with per-event settle gating so keyUp
// never overtakes rawKeyDown during TPlugListForm's 4K filter repaints.
// If rawKeyDown records 0 entries (focus left #desktop), skip keyUp so no stray
// release is dispatched; the caller treats focusLost as a hard failure.
async function pickerTypeChar(guest, ch) {
  const k = charKey(ch);
  const downMark = await markSeq(guest.page);
  await guest.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', code: k.code, key: k.key, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers: 0 });
  const downState = await waitRecordsState(guest.page, downMark, 1, KEY_SETTLE_MS);
  if (downState.count === 0) {
    return classifyKeyDelivery(downState, { ok: false, count: 0, pending: 0, dropped: 0, skipped: true });
  }
  const upMark = await markSeq(guest.page);
  await guest.send('Input.dispatchKeyEvent', { type: 'keyUp', code: k.code, key: k.key, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers: 0 });
  const upState = await waitRecordsState(guest.page, upMark, 1, KEY_SETTLE_MS);
  return classifyKeyDelivery(downState, upState);
}

// Send the two left clicks with bounded per-phase settle gating (<= 90 ms per
// phase, <= 180 ms before down2) so fast ticks settle in order while Worker
// INLINE_GIVEUP_MS (150 ms) x 2 never pushes down2 past ss_input.c's 500 ms
// DOUBLE_CLICK_MS. Within the 90 ms cap, monotonic down/up order relies on the
// IdleDriver / input ring FIFO invariant (app/src/engine/idle-driver.ts submit/
// apply, lines 165-192 & 243-244); if pre-#2041 drainRing() vs ss_input_ring_poll()
// traps or reorders an event, evaluateDblclickRecords flags `pending`/`reordered`
// so the caller recovers cleanly without masking valid <= 450 ms clicks.
async function pickerDblclick(guest, gx, gy) {
  const c = await guest.pointAt(gx, gy);
  const moveMark = await markSeq(guest.page);
  await guest.move(c);
  // guest.move dispatches synchronously (+ 60 ms) and emits 0 records if already at c,
  // so minCount=0 drains the emitted move record when present without timing out if unchanged.
  const moved = (await waitRecordsState(guest.page, moveMark, 0, TIMEOUT)).ok;
  const mark = await markSeq(guest.page);
  const phases = [
    ['mousePressed', 1, 1, 'd1'],
    ['mouseReleased', 0, 1, 'u1'],
    ['mousePressed', 1, 2, 'd2'],
    ['mouseReleased', 0, 2, 'u2'],
  ];
  const steps = [];
  let clickT0 = 0;
  let down2At = null;
  for (let i = 0; i < phases.length; i++) {
    const [type, buttons, clickCount, label] = phases[i];
    const t0 = Date.now();
    if (i === 0) clickT0 = t0;
    if (i === 2) down2At = t0 - clickT0;
    await guest.send('Input.dispatchMouseEvent', { type, x: c.x, y: c.y, button: 'left', buttons, clickCount, pointerType: 'mouse' });
    const budgetMs = dblclickPhaseWaitMs(i, Date.now() - clickT0);
    if (budgetMs > 0) {
      const st = await waitRecordsState(guest.page, mark, i + 1, budgetMs, 'button ');
      const dt = Date.now() - t0;
      const tag = st.ok ? `${dt}ms` : i < 3 ? `cap${dt}ms` : `to${dt}ms`;
      steps.push(`${label}:${tag}`);
    } else {
      steps.push(`${label}:0ms`);
    }
  }
  const rawRecords = await guest.page.evaluate((m) => (
    (window.__app?.latency?.records ?? [])
      .filter((r) => r.seq > m && r.desc.startsWith('button '))
      .map((r) => ({ desc: r.desc, tInject: r.tInject, tIdle: r.tIdle, dropped: r.dropped }))
  ), mark).catch(() => null);
  const meta = evaluateDblclickRecords(rawRecords);
  const dispatchPart = down2At !== null ? ` disp=${down2At}ms` : '';
  return {
    diag: `${moved ? '' : 'move-timeout '}${steps.join(',')}${dispatchPart} (inj ${meta.text})`,
    ...meta,
  };
}

// Close TPlugListForm with Escape so its 4K pulse loop stops, allowing the
// engine to reach onEngineIdle() and flush any trapped Worker queue events
// within TIMEOUT before opening a clean replacement F8 session. Does not call
// focusDesktop() so any decision 0260 focus-restoration failure remains gated.
async function closePickerForRetry(guest, listLid, sessionMark) {
  let gone = false;
  for (let i = 0; i < 4 && !gone; i++) {
    await guest.escape();
    gone = await waitGone(guest, [listLid], 2000);
    if (!gone && !(await windowTable(guest)).top.some((w) => w.lid === listLid)) gone = true;
  }
  if (!gone) return false;
  const drained = await waitRecordsState(guest.page, sessionMark, 0, TIMEOUT);
  return drained.ok;
}

async function listRoute(guest, mx) {
  await mixerInsert(guest, 1); // Insert 2 is the selected insert, so the FX panel shows its slots
  const mixerCaption = (t) => t.children.find((w) => w.vis && w.cls === MIXER)?.text;
  const insert2 = await waitTable(guest, async (t) => t.children.some((w) => w.vis && w.cls === MIXER && w.text === 'Mixer - Insert 2'), TIMEOUT);
  let list = null, drawn = 'not sampled', filtered = 'not sampled', typed = '', target = null, targetKind = 'none', pulse = null, undimmed = null;
  let totalDeliveries = 0;
  const widths = [], picks = [], sessionLogs = [];
  const desc = (hit) => (hit ? `${hit.top.join(' | ')} (comps=${hit.components})` : 'none');
  const finish = async (ok, note, table = null) => {
    const t = table ?? await windowTable(guest);
    const editors = windowsOf(t).filter((w) => w.cls === 'TPluginForm');
    const targetDesc = target ? `${target.x},${target.y} (${targetKind})` : 'none';
    const wDesc = widths.length ? ` [w=${widths.join(',')}]` : '';
    const recDesc = sessionLogs.length ? `; recovery(${sessionLogs.length}) ${sessionLogs.join(' | ')}` : '';
    return { ok, notes: [
      `(b) ${note}`,
      `(b) picker: caption ${mixerCaption(t) ?? 'none'}; list ${list ? `${list.w}x${list.h} at ${list.x},${list.y}` : 'none'}; tiles ${drawn}; query ${JSON.stringify(typed)}${wDesc}; filtered tiles ${filtered}; target ${targetDesc}; pulse ${desc(pulse)}; undimmed ${desc(undimmed)}; pick ${picks.join(' ; ') || 'not run'}${recDesc}`,
      `(b) TPluginForm list: ${editors.map((w) => `${w.label} (lid ${w.lid}, visible ${w.vis})`).join(' | ') || 'none'}`,
    ] };
  };
  if (!insert2) return finish(false, 'the Mixer did not select Insert 2');
  const empty = await slotLabelHash(guest, mx, 1);

  for (let session = 0; session < MAX_PICKER_SESSIONS; session++) {
    list = null;
    drawn = 'not sampled';
    filtered = 'not sampled';
    typed = '';
    target = null;
    targetKind = 'none';
    pulse = null;
    undimmed = null;
    widths.length = 0;

    if (session > 0) {
      await mixerInsert(guest, 1);
      const kept = await waitTable(guest, async (t) => t.children.some((w) => w.vis && w.cls === MIXER && w.text === 'Mixer - Insert 2'), TIMEOUT);
      if (!kept) return finish(false, 'the Mixer did not select Insert 2 before F8 retry');
    }

    const sessionMark = await markSeq(guest.page);
    const base = await openLids(guest);
    await guest.focusDesktop();
    const f8Mark = await markSeq(guest.page);
    await fkeyPress(guest, 8);
    await waitRecordsState(guest.page, f8Mark, 2, TIMEOUT);
    list = await waitTable(guest, async (t) => t.top.find((w) => w.cls === 'TPlugListForm' && !base.has(w.lid)), PICKER_MS);
    if (!list) return finish(false, 'F8 did not open the plugin list');

    // Sample the Effects tile field (right half, excluding the far-right category sidebar
    // and top/bottom chrome), independent of any particular plugin's grid position.
    const tiles = {
      x: Math.round(list.x + list.w * 0.50),
      y: Math.round(list.y + list.h * 0.15),
      w: Math.round(list.w * 0.42),
      h: Math.round(list.h * 0.70),
    };
    const initial = await waitPickerTiles(guest, tiles);
    drawn = initial ? 'settled' : `not settled within ${PICKER_MS} ms`;
    if (!initial) return finish(false, 'the plugin list did not draw stable tiles');

    // Centered search header strip: draws zero amber pixels on open until typing starts.
    const search = { x: list.x + list.w / 2 - 180, y: list.y, w: 360, h: 65 };
    let width;
    try {
      width = pickerSearchWidth(await presented(guest, search));
    } catch (e) {
      return finish(false, `could not sample the picker search header: ${String(e?.message ?? e)}`);
    }
    if (width !== 0) return finish(false, 'the picker search was not empty on open');
    // Picker search matches substrings. Type the distinctive word one character at a
    // time, settling each keyDown/keyUp pair and waiting for the lifted picker to paint
    // each glyph before sending the next so characters are never reordered or dropped.
    // Never refocus #desktop mid-typing so product focus restoration (decision 0260) remains gated.
    let reopenForTyping = false;
    for (const ch of EFFECT.split(' ').at(-1).toLowerCase()) {
      let lastWidth = width;
      const keyRes = await pickerTypeChar(guest, ch);
      const next = keyRes.focusLost ? null : await waitFor(async () => {
        lastWidth = pickerSearchWidth(await presented(guest, search));
        return lastWidth > width ? lastWidth : null;
      }, keyRes.ok ? PICKER_MS : 2500);
      const typingAction = decideTypingAction({ drew: Boolean(next), keyRes, session, maxSessions: MAX_PICKER_SESSIONS });
      if (typingAction === 'reopen') {
        const closedForRetry = await closePickerForRetry(guest, list.lid, sessionMark);
        sessionLogs.push(`s${session + 1}:char(${JSON.stringify(ch)},${keyRes.diag})->${closedForRetry ? 'reopen' : 'close-failed'}`);
        if (closedForRetry) {
          reopenForTyping = true;
          break;
        }
      }
      if (typingAction !== 'next') {
        const act = await activeId(guest.page).catch(() => 'err');
        const pend = await guest.page.evaluate(() => window.__app?.latency?.pending ?? null).catch(() => null);
        return finish(false, `the picker did not draw search character ${JSON.stringify(ch)} (prior width ${width}, last ${lastWidth}, key ${keyRes.diag}, active ${act}, pending ${pend})`);
      }
      typed += ch;
      width = next;
      widths.push(width);
    }
    if (reopenForTyping) continue;

    const match = await waitPickerTiles(guest, tiles, initial.layout);
    filtered = match ? 'settled and changed' : `not settled on a changed frame within ${PICKER_MS} ms`;
    if (!match) return finish(false, 'the filtered tiles did not settle');

    const pulseFrames = [match.pic];
    for (const ms of [300, 350]) {
      await sleep(ms);
      pulseFrames.push(await presented(guest, tiles));
    }
    pulse = pickerPulseTarget(tiles, pulseFrames);
    undimmed = pickerUndimmedTarget(tiles, initial.pic, match.pic);
    target = pulse ?? undimmed;
    targetKind = pulse ? 'pulse' : undimmed ? 'undimmed' : 'none';
    if (!target) return finish(false, 'could not locate the highlighted tile in the filtered picker');

    let closed = false;
    let reopenForPick = false;
    for (let attempt = 0; attempt < MAX_DBLCLICK_ATTEMPTS && totalDeliveries < MAX_TOTAL_DBLCLICKS && !closed; attempt++) {
      if (attempt > 0) await sleep(300);
      const pick = await pickerDblclick(guest, target.x, target.y);
      totalDeliveries++;
      picks.push(session > 0 ? `s${session + 1}:${pick.diag}` : pick.diag);
      const canRecover = pick.stalled && totalDeliveries < MAX_TOTAL_DBLCLICKS && (attempt + 1 < MAX_DBLCLICK_ATTEMPTS || session + 1 < MAX_PICKER_SESSIONS);
      closed = await waitGone(guest, [list.lid], canRecover ? 1500 : PICKER_MS);
      if (!closed && !(await windowTable(guest)).top.some((w) => w.lid === list.lid)) closed = true;
      const action = decideDblclickAction({
        closed,
        meta: pick,
        attempt,
        maxAttempts: MAX_DBLCLICK_ATTEMPTS,
        session,
        maxSessions: MAX_PICKER_SESSIONS,
        totalDeliveries,
        maxTotalDeliveries: MAX_TOTAL_DBLCLICKS,
      });
      if (action === 'done' || action === 'fail') break;
      if (action === 'reopen') {
        const closedForRetry = await closePickerForRetry(guest, list.lid, sessionMark);
        sessionLogs.push(`s${session + 1}:pick(${pick.reason})->${closedForRetry ? 'reopen' : 'close-failed'}`);
        if (closedForRetry) reopenForPick = true;
        break;
      }
    }
    if (reopenForPick) continue;

    const editor = await waitEditorOf(guest, 2, PICKER_MS);
    const afterPick = await windowTable(guest);
    const escaped = editor ? await escapeEditor(guest, editor, PICKER_MS) : false;
    const changed = Boolean(editor) && empty !== await slotLabelHash(guest, mx, 1);
    return finish(closed && changed && escaped,
      `Insert 2 Slot 1 > F8 plugin list > Fruity Balance: list closed ${closed}, editor opened ${Boolean(editor)}, closed ${escaped}, label changed ${changed}`, afterPick);
  }
  return finish(false, 'the plugin list exhausted recovery attempts');
}

export async function mixerFxInsert(ctx) {
  const { guest } = ctx;
  const mx = await fixtureMixer(ctx);
  const a = await chooserRoute(guest, mx);
  const b = await listRoute(guest, mx);
  return done(a.ok && b.ok, { chooser: a.ok, list: b.ok }, [...a.notes, ...b.notes]);
}

export async function mixerMeter({ guest }) {
  const mx = await frontMixer(guest);
  // Sample only the luminous stereo bars of Master, not the fader or insert LEDs.
  const area = { x: mx.x + 77, y: mx.y + 52, w: 12, h: 97 };
  let nonSilent = 0, changed = false, stopped = false;
  try {
    if ((await soundOn(guest)).sound) {
      let before = await snap(guest), previous;
      for (let i = 0; i < 20; i++) {
        const now = await snap(guest);
        const d = diff(before, now);
        before = now;
        if (d.device > 0 && d.nonSilent > 0) {
          nonSilent += d.nonSilent;
          const current = await presentedHash(guest, area);
          if (previous !== undefined && previous !== current) { changed = true; break; }
          previous = current;
        }
        await sleep(150);
      }
    }
  } finally {
    stopped = await playStop(guest);
  }
  return done(changed && nonSilent > 0 && stopped, { area, changed, nonSilentQuanta: nonSilent, stopped },
    [`Master meter changed during playback ${changed}; nonSilentQuanta +${nonSilent}; transport stopped ${stopped}`]);
}
