// smoke/playlist-drag (Harness V2):
// Real interactive Playlist drag test (dragging inside Playlist grid & caption bar).
// Guards against Playlist drag crashes, traps, and frozen UI regressions.
import { windowTable } from '../../lib/common.mjs';
import { absoluteRect, childrenOfClass } from '../../lib/dump.mjs';
import { clearBlockingModals, clearProblems, closeWelcome, dismissProblems, isEngineStopped, noThanks, readEngineState, sleep, waitProjectOpen, waitStable, WELCOME } from '../../lib/flow.mjs';
import { decodePicture, regionHash } from '../../lib/picture.mjs';
import { PLAYLIST } from '../../lib/windows.mjs';

async function dumpPic(guest) {
  for (const t0 = Date.now(); ;) {
    try {
      const d = await guest.ev('(async () => await window.__app.deskDumpBase64(true))()');
      return decodePicture({ base64: d.base64, width: d.width, height: d.height });
    } catch (e) {
      if (!/ask again/.test(String(e?.message ?? e)) || Date.now() - t0 >= 60000) throw e;
      await sleep(100);
    }
  }
}

/** Finds the visible Playlist child window (TEventEditForm, excluding Piano roll) and its caption bar if present. */
async function findPlaylist(guest) {
  const t = await windowTable(guest);
  const c = childrenOfClass(t, [PLAYLIST]).find((x) => x.vis && !/^Piano roll/.test(x.text ?? ''));
  if (!c) return null;
  const rect = absoluteRect(t, c.lid);
  if (!rect) return null;
  const capChild = childrenOfClass(t, ['TNewCaption']).find((x) => x.vis && x.parent === c.lid && x.w > 10 && x.h > 6);
  const cap = capChild ? absoluteRect(t, capChild.lid) : null;
  return { lid: c.lid, ...rect, cap };
}

/** Clears startup/blocking modals (TGDPRModule, TDemucsForm, TMsgForm, TInAppShopForm) and exits early if the engine stopped. */
export async function clearStartupModals(guest, { noThanksFn = noThanks, waitGoneMs = 2000, remixWaitMs = 5000 } = {}) {
  return clearBlockingModals(guest, { noThanksFn, waitGoneMs, remixWaitMs });
}

/** Collects bounded window diagnostics (engineState, visible top-level windows, Playlist visibility/rect) for failure notes. */
export async function formatPlaylistDiagnostics(guest, { windowTableFn = windowTable } = {}) {
  const st = await readEngineState(guest);
  const engineState = st?.state ?? 'unreadable';
  const t = await windowTableFn(guest).catch(() => null);
  const topWindows = t && Array.isArray(t.top)
    ? t.top.map((w) => `${w.cls || '?'}(${JSON.stringify(w.title ?? '')} ${w.w}x${w.h})`)
    : [];
  const plChild = t
    ? (childrenOfClass(t, [PLAYLIST]).find((x) => x.vis && !/^Piano roll/.test(x.text ?? ''))
      ?? childrenOfClass(t, [PLAYLIST]).find((x) => !/^Piano roll/.test(x.text ?? ''))
      ?? null)
    : null;
  const plRect = t && plChild ? absoluteRect(t, plChild.lid) : null;
  const rectText = plRect ? `${plRect.x},${plRect.y},${plRect.w}x${plRect.h}` : 'null';
  return `diag: engineState=${engineState}, Playlist={visible:${Boolean(plChild?.vis)},rect:${rectText}}, topWindows=[${topWindows.slice(0, 12).join(', ') || 'none'}]`;
}

export default {
  name: 'playlist-drag',
  expectFail: null,
  displays: ['4k-dpr1', '4k-dpr2'],
  async run({ guest, log }) {
    const notes = [];
    const first = await waitStable(guest, 180000);
    if (first.state !== 'engine-idle') return { ok: false, engineState: first.state, notes: [`first state ${first.state}`] };
    if (await guest.findWindow((w) => w.cls === WELCOME)) {
      await noThanks(guest);
      await closeWelcome(guest);
    }
    const opened = await waitProjectOpen(guest, first.title, 120000);
    if (!opened.opened || isEngineStopped(opened)) {
      notes.push('default project did not open', await formatPlaylistDiagnostics(guest));
      return { ok: false, engineState: opened.state, notes };
    }
    await dismissProblems(guest);
    await clearProblems(guest, { settleMs: 1500, limitMs: 15000 });
    const modals = await clearStartupModals(guest);
    if (modals.stopped) {
      notes.push(`early exit after startup modal cleanup (${modals.stopped})`, await formatPlaylistDiagnostics(guest));
      return { ok: false, engineState: modals.stopped, notes };
    }

    let pl = await findPlaylist(guest);
    if (!pl) {
      await guest.focusDesktop();
      await guest.key('F5', 'F5', 0x74);
      await sleep(1000);
      const stAfterF5 = await readEngineState(guest);
      if (isEngineStopped(stAfterF5)) {
        notes.push(`early exit after F5 (${stAfterF5.state})`, await formatPlaylistDiagnostics(guest));
        return { ok: false, engineState: stAfterF5.state, notes };
      }
      pl = await findPlaylist(guest);
    }
    if (!pl) {
      notes.push('Playlist window (TEventEditForm) did not open', await formatPlaylistDiagnostics(guest));
      return { ok: false, engineState: (await readEngineState(guest))?.state ?? opened.state, notes };
    }

    const preDragState = await readEngineState(guest);
    if (isEngineStopped(preDragState)) {
      notes.push(`early exit before Playlist drag (${preDragState.state})`, await formatPlaylistDiagnostics(guest));
      return { ok: false, engineState: preDragState.state, notes };
    }

    const k = await guest.guestPerCss();
    const rect = { x: pl.x, y: pl.y, w: pl.w, h: pl.h };
    const pic0 = await dumpPic(guest);
    const hash0 = regionHash(pic0, rect);

    // Drag across Playlist grid area (placing/dragging a clip horizontally across bars)
    await guest.focusDesktop();
    const startPt = { x: Math.round(pl.x + pl.w * 0.35), y: Math.round(pl.y + pl.h * 0.42) };
    const endPt = { x: Math.round(pl.x + pl.w * 0.58), y: Math.round(pl.y + pl.h * 0.48) };
    await guest.drag(startPt, endPt, 12);
    await sleep(400);

    const midState = await readEngineState(guest);
    if (isEngineStopped(midState)) {
      notes.push(`early exit after Playlist grid drag (${midState.state})`, await formatPlaylistDiagnostics(guest));
      return { ok: false, engineState: midState.state, notes };
    }

    // Also drag Playlist caption bar slightly to verify window-drag path doesn't crash
    await guest.focusDesktop();
    const barStart = pl.cap
      ? { x: Math.round(pl.cap.x + pl.cap.w * 0.35), y: Math.round(pl.cap.y + pl.cap.h * 0.5) }
      : { x: Math.round(pl.x + pl.w * 0.35), y: Math.round(pl.y + Math.max(8, 11 * k)) };
    const barEnd = { x: barStart.x + Math.round(40 * k), y: barStart.y + Math.round(20 * k) };
    await guest.drag(barStart, barEnd, 8);
    await sleep(400);

    const pic1 = await dumpPic(guest);
    const plAfter = await findPlaylist(guest);
    const moved = !!plAfter && (plAfter.x !== pl.x || plAfter.y !== pl.y);
    const hash1 = regionHash(pic1, rect);
    const end = (await readEngineState(guest)) ?? { state: 'unreadable' };
    const changed = moved || hash0 !== hash1;
    const ok = end.state === 'engine-idle' && changed;
    notes.push(`Playlist (${pl.x},${pl.y}) ${pl.w}x${pl.h}: moved=${moved}, gridChanged=${hash0 !== hash1}, state=${end.state}`);
    if (!ok) {
      notes.push(await formatPlaylistDiagnostics(guest));
    }
    log(notes.at(-1));
    return {
      ok,
      engineState: end.state,
      notes,
      results: { moved, gridChanged: hash0 !== hash1, before: { x: pl.x, y: pl.y }, after: plAfter ? { x: plAfter.x, y: plAfter.y } : null },
    };
  },
};
