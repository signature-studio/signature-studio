// The steps a person takes at the start: the usage-data box ("No thanks"), the Welcome window and its Default row, the "Problems loading the project" box,
// and the engine's open box (Ctrl+O). The positions are guest pixels from the window table (the Welcome window, the Problems box) and the offsets
// measured by tools/smoke/welcome-flow.mjs and tools/clipboard/measure.mjs. A window's offsets do not depend on the guest screen's size.
import fs from 'node:fs';
import path from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const WELCOME = 'TWelcomeWizard';
const NO_THANKS = { dx: 512, dy: 307 };
const LIST = { dx: 235, dy: 180 };
const DEFAULT_ROW = { dx: 235, dy: 117 };
const PROBLEMS = /Problems loading/;
const PROBLEMS_OK = { dx: 368, dyFromBottom: 29 };
export const MISSING_PLUGINS = 'TMissingPluginsForm';
const isProblemsWindow = (x) => x.cls === MISSING_PLUGINS || PROBLEMS.test(x.title);

/** waits until the engine is idle, or has stopped (error, exited), or the limit; returns the last state with `waitedMs` */
export async function waitStable(guest, ms) {
  const t0 = Date.now();
  let s = null;
  while (Date.now() - t0 < ms) {
    s = await guest.state().catch(() => null);
    if (s && (s.state === 'engine-idle' || s.state === 'error' || s.state === 'exited')) break;
    await sleep(300);
  }
  return { ...(s ?? { state: 'unreadable' }), waitedMs: Date.now() - t0 };
}

/** the usage-data box: "No thanks". The box is centred on the #desktop box, and its "No thanks" is 75 and 20 CSS px from the centre (measured at 1836 x 1056
 *  and at 1580 x 1044 CSS px: the same offset), so it is placed in CSS px, not in guest pixels */
const NO_THANKS_CSS = { dx: 75, dy: 20 };
export async function noThanks(guest) {
  const d = await guest.desk();
  await guest.clickCss(d.x + d.w / 2 + NO_THANKS_CSS.dx, d.y + d.h / 2 + NO_THANKS_CSS.dy);
  await sleep(2500);
  return true;
}

/** the Welcome window is closed with Escape: the default project opens (tools/smoke/welcome-flow.mjs, flow B). Retries focusDesktop+Escape if headless focus slips and Welcome stays open while engine-idle (pass { retries: 1 } for strict single-shot Welcome-close gates) */
export async function closeWelcome(guest, { retries = 3, waitMs = 2500, pollMs = 250 } = {}) {
  const attempts = Math.max(1, Number(retries) || 1);
  for (let attempt = 0; attempt < attempts; attempt++) {
    await guest.focusDesktop();
    if (attempt > 0) {
      const preState = await guest.state().catch(() => null);
      if (preState && preState.state !== 'engine-idle') return;
      const preWin = await guest.findWindow((x) => x.cls === WELCOME).catch(() => undefined);
      if (!preWin) return;
    }
    await guest.escape();
    if (attempt + 1 >= attempts) return;
    const deadline = Date.now() + waitMs;
    let stillWelcomeIdle = true;
    while (Date.now() < deadline) {
      await sleep(pollMs);
      const cur = await guest.state().catch(() => null);
      if (cur && cur.state !== 'engine-idle') return;
      const win = await guest.findWindow((x) => x.cls === WELCOME).catch(() => undefined);
      if (win === null) return;
      stillWelcomeIdle = cur?.state === 'engine-idle' && Boolean(win);
    }
    if (!stillWelcomeIdle) return;
  }
}

/** the title and the Welcome window: the project is open when the title has changed, the Welcome window is gone, and engine-idle has settled (not merely a brief gap before default-project load / TMissingPluginsForm). Pass { dismissProblemsOnWait: true } for non-startup demo/project opens so modal TMissingPluginsForm windows are dismissed while waiting instead of deadlocking title settlement. */
export async function waitProjectOpen(
  guest,
  titleBefore,
  ms,
  { settleMs = 1500, quietMs = 4000, pollMs = 300, dismissProblemsOnWait = false } = {},
) {
  const t0 = Date.now();
  let last = null;
  let dismissedProblems = 0;
  while (Date.now() - t0 < ms) {
    last = await guest.state().catch(() => null);
    if (last && (last.state === 'error' || last.state === 'exited')) break;
    if (dismissProblemsOnWait && (await dismissProblems(guest))) {
      dismissedProblems++;
      continue;
    }
    if (last && last.state === 'engine-idle' && last.title !== titleBefore && !(await guest.findWindow((x) => x.cls === WELCOME))) {
      const s0 = Date.now();
      while (Date.now() - t0 < ms) {
        await sleep(pollMs);
        if (dismissProblemsOnWait && (await dismissProblems(guest))) {
          dismissedProblems++;
          break;
        }
        const cur = await guest.state().catch(() => null);
        if (cur && (cur.state === 'error' || cur.state === 'exited')) {
          return { ...cur, opened: false, waitedMs: Date.now() - t0, dismissedProblems };
        }
        if (!cur || cur.state !== 'engine-idle' || cur.title === titleBefore || (await guest.findWindow((x) => x.cls === WELCOME))) {
          last = cur ?? last;
          break;
        }
        last = cur;
        const quiet = Date.now() - s0;
        if ((quiet >= settleMs && (await guest.findWindow(isProblemsWindow))) || quiet >= quietMs) {
          return { ...cur, opened: true, waitedMs: Date.now() - t0, dismissedProblems };
        }
      }
    }
    await sleep(pollMs);
  }
  return { ...(last ?? { state: 'unreadable' }), opened: false, waitedMs: Date.now() - t0, dismissedProblems };
}

/** the "Problems loading the project" box (it comes with the default project): its Ok is clicked (with Enter/Escape fallback if still open); returns true when it was there.
 *  The offsets are CSS px (measured at DPR 1); a window's size in guest px grows with the DPR, so they are scaled by guest px per CSS px */
export async function dismissProblems(guest, { waitMs = 0, pollMs = 250 } = {}) {
  const t0 = Date.now();
  let box = await guest.findWindow(isProblemsWindow);
  while (!box && waitMs > 0 && Date.now() - t0 < waitMs) {
    await sleep(pollMs);
    box = await guest.findWindow(isProblemsWindow);
  }
  if (!box) return false;
  const k = await guest.guestPerCss();
  await guest.click(box.x + PROBLEMS_OK.dx * k, box.y + box.h - PROBLEMS_OK.dyFromBottom * k);
  let gone = await guest.waitFor(async () => ((await guest.findWindow(isProblemsWindow)) ? null : true), 3000, 'the Problems box closes');
  if (!gone) {
    await guest.key('Enter', 'Enter', 13);
    gone = await guest.waitFor(async () => ((await guest.findWindow(isProblemsWindow)) ? null : true), 2000, 'the Problems box closes (Enter)');
  }
  if (!gone) {
    await guest.escape();
    await guest.waitFor(async () => ((await guest.findWindow(isProblemsWindow)) ? null : true), 5000, 'the Problems box closes (Escape)');
  }
  await sleep(500);
  return true;
}

/**
 * the "Problems loading the project" box (TMissingPluginsForm) that a project with missing plugins brings: Enter answers it (its default button), and Escape when it stays.
 * It is looked for until it has not been seen for `settleMs` (a box can come after the project's load); `limitMs` bounds the whole. Returns the number of answers.
 */
export async function clearProblems(guest, { settleMs = 0, limitMs = 20000 } = {}) {
  const isBox = async () => (await guest.windows().catch(() => [])).some((x) => x.cls === MISSING_PLUGINS);
  const t0 = Date.now();
  let quietSince = Date.now();
  let n = 0;
  while (Date.now() - t0 < limitMs) {
    if (await isBox()) {
      n++;
      await guest.key('Enter', 'Enter', 13);
      await sleep(1000);
      if (await isBox()) {
        await guest.escape();
        await sleep(800);
      }
      quietSince = Date.now();
    } else {
      if (Date.now() - quietSince >= settleMs) break;
      await sleep(500);
    }
  }
  return n;
}

/** the page's file manager window (Issue #1519) is the engine's Open / Save dialog: it is up while #fx-input-files (its Upload input) is in the page. The page opens no browser chooser for it */
export const WINDOW = "document.getElementById('fx-input-files') ? 'explorer' : null";

/** the window's list has its first listing (the path is drawn): the rows it shows are then the folder's */
export async function waitListing(guest, ms = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await guest.ev("(() => { const c = document.getElementById('fx-crumbs'); return !!c && c.textContent.trim() !== ''; })()")) {
      await sleep(300);
      return true;
    }
    await sleep(200);
  }
  return false;
}

/** the paths given to the window's Upload (a file: #fx-input-files; a folder: #fx-input-dir, which takes a folder); a name the window already lists is not uploaded again (a clash would ask the person) */
export async function uploadToWindow(guest, cdp, paths) {
  for (const p of paths) {
    const name = path.basename(p);
    const row = `#fx-list [data-name="${name}"]`;
    if (await guest.ev(`!!document.querySelector(${JSON.stringify(row)})`)) continue;
    const selector = fs.statSync(p).isDirectory() ? '#fx-input-dir' : '#fx-input-files';
    const doc = await cdp.send('DOM.getDocument', {});
    const q = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
    if (!q.nodeId) throw new Error(`${selector} is not a node`);
    await cdp.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [p] });
    const t1 = Date.now();
    while (!(await guest.ev(`!!document.querySelector(${JSON.stringify(row)})`))) {
      if (Date.now() - t1 >= 30000) throw new Error(`${name} is not listed in the file manager 30 s after the upload`);
      await sleep(500);
    }
  }
}

const ROW_EVAL_LIMIT_MS = 20000;

const DIALOG_STATE_EXPR =
  "(() => { const open = Boolean(document.getElementById('fx-input-files')); const rows = Array.from(document.querySelectorAll('#fx-list [data-name]'), (r) => ({ name: r.getAttribute('data-name'), ariaSelected: r.getAttribute('aria-selected') })); const statusEl = document.getElementById('fx-status'); const status = (statusEl?.textContent ?? '').trim(); const statusError = statusEl?.dataset?.error === '1'; return { open, rows, status, statusError }; })()";

export const FILE_DLG_WAIT_STATE_EXPR =
  '(() => { const hist = Array.isArray(window.__app?.fileDlg?.history) ? window.__app.fileDlg.history : []; const last = hist.length ? hist[hist.length - 1] : null; return { requests: window.__app?.fileDlg?.requests?.length ?? 0, open: Boolean(window.__app?.fileDlg?.open), lastOutcome: last?.outcome ?? null, lastId: last?.id ?? null, lastKind: last?.kind ?? null, lastFiles: typeof last?.files === "number" ? last.files : null, lastBytes: typeof last?.bytes === "number" ? last.bytes : null }; })()';

export const FILE_DLG_DIAG_EXPR =
  "(() => { const a = window.__app; const raw = a && a.pageLog ? a.pageLog() : []; const trim = (l) => String(l).slice(0, 120); const matched = raw.filter((l) => /dialog|chooser|Open|Save|cancelled|refused|unavailable|storage|reason|error|is in its memory/i.test(l)); const priority = matched.filter((l) => /cancelled|refused|unavailable|storage|reason|error|is in its memory/i.test(l) && !/\\boffers:/.test(l)); const prio = priority.slice(-6); const other = matched.filter((l) => !priority.includes(l)); const rest = other.slice(-Math.max(0, 8 - prio.length)); const hist = Array.isArray(a?.fileDlg?.history) ? a.fileDlg.history.slice(-5) : null; return { requests: a?.fileDlg?.requests?.length ?? null, open: a?.fileDlg?.open ?? null, state: a?.state ?? null, lines: [...prio, ...rest].map(trim), history: hist }; })()";

export const DEMO_OPEN_DIAG_EXPR =
  "(() => { const s = document.getElementById('fx-status'); const fd = window.__app?.fileDlg; const hist = Array.isArray(fd?.history) ? fd.history.slice(-5) : null; return { fxOpen: Boolean(document.getElementById('fx-input-files')), status: (s?.textContent ?? '').trim().slice(0, 120), statusError: s?.dataset?.error === '1', fileDlgOpen: Boolean(fd?.open), requests: fd?.requests?.length ?? null, history: hist }; })()";

export function formatDemoOpenFailureNote({ startTitle = null, end = null, dialog = null, fileDlgDiag = null, windows = [] } = {}) {
  const winSummary = Array.isArray(windows) && windows.length
    ? windows.slice(0, 12).map((w) => `${w.cls || '?'}(${JSON.stringify(w.title ?? '')})`).join(', ')
    : 'none';
  const errPart = end?.error ? `, error=${JSON.stringify(String(end.error).slice(0, 200))}` : '';
  const logPart = Array.isArray(fileDlgDiag?.lines) && fileDlgDiag.lines.length ? `, logLines=${JSON.stringify(fileDlgDiag.lines)}` : '';
  return `demo did not open (startTitle=${JSON.stringify(startTitle)}, endTitle=${JSON.stringify(end?.title ?? null)}, state=${end?.state ?? null}${errPart}, dialog=${JSON.stringify(dialog)}, windows=[${winSummary}]${logPart})`;
}

async function rowPoint(guest, name, limitMs = ROW_EVAL_LIMIT_MS) {
  let timer;
  const evalPromise = guest.page.evaluate((targetName) => {
    const e = Array.from(document.querySelectorAll('#fx-list [data-name]')).find(
      (el) => el.getAttribute('data-name') === targetName,
    );
    if (!e) return null;
    // Scroll only #fx-list itself (never ancestors such as #desktop) when the row is outside the list viewport
    const list = document.getElementById('fx-list');
    if (list && list.scrollHeight > list.clientHeight) {
      const lb = list.getBoundingClientRect();
      const rb = e.getBoundingClientRect();
      if (rb.top < lb.top) list.scrollTop -= lb.top - rb.top;
      else if (rb.bottom > lb.bottom) list.scrollTop += rb.bottom - lb.bottom;
    }
    const b = e.getBoundingClientRect();
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  }, name);
  return Promise.race([
    evalPromise,
    new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error(`timeout ${limitMs} ms: evaluate`)), limitMs);
    }),
  ])
    .finally(() => clearTimeout(timer))
    .catch((e) => {
      throw new Error(`evaluate: ${String(e?.message ?? e).slice(0, 300)}`);
    });
}

/** a row of the window's list (by its name) is pressed; with `ctrl` it is added to the selection */
export async function clickRow(guest, name, { ctrl = false, limitMs = ROW_EVAL_LIMIT_MS } = {}) {
  const r = await rowPoint(guest, name, limitMs);
  if (!r) throw new Error(`no row ${name} in the file manager`);
  await guest.move(r);
  await guest.press(r, 'left', 1, ctrl ? 2 : 0);
}

/** Ctrl+O (File > Open) shows the page's file manager window in selection mode; the project file is uploaded into it, chosen in its list and answered with Open.
 *  Bounded phase limits: Ctrl+O <= 40 s (retrying focus-slip with no new fileDlg request and newly settled cancelled/refused dialogs tracked via monotonic fileDlg.history id), waitListing <= 20 s, uploadToWindow <= 30 s, up to 3 selection/Open attempts (#fx-ok is only pressed once the named row has aria-selected="true"), plus up to 15 s read-only settle wait; when the dialog closes, verifies fileDlg.history recorded outcome === "answered" (retrying or throwing immediately on silent cancelled/refused/unsettled closes instead of hanging caller waits). */
export async function openProjectFile(
  guest,
  cdp,
  projectPath,
  log,
  {
    openRetries = 3,
    openRetryDelayMs = 5000,
    cancelledRetryDelayMs = 500,
    openTimeoutMs = 40000,
    openPollMs = 500,
    confirmRetries = 3,
    closeWaitMs = 3000,
    settleTimeoutMs = 15000,
    pollMs = 150,
  } = {},
) {
  if (!fs.existsSync(projectPath)) throw new Error(`no project file ${projectPath}`);
  const expectedBytes = fs.statSync(projectPath).size;
  // the page answers the engine in its window (Issue #1519). If a browser chooser opened anyway, the interception reports it (filechooser) instead of showing it
  await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true });
  await dismissProblems(guest);
  const readWaitState = async () => {
    const ws = await guest.ev(FILE_DLG_WAIT_STATE_EXPR).catch(() => null);
    if (!ws || typeof ws !== 'object') {
      return { requests: 0, open: false, lastOutcome: null, lastId: null, lastKind: null, lastFiles: null, lastBytes: null };
    }
    return {
      requests: Number(ws.requests) || 0,
      open: Boolean(ws.open),
      lastOutcome: ws.lastOutcome ?? null,
      lastId: ws.lastId ?? null,
      lastKind: ws.lastKind ?? null,
      lastFiles: typeof ws.lastFiles === 'number' ? ws.lastFiles : null,
      lastBytes: typeof ws.lastBytes === 'number' ? ws.lastBytes : null,
    };
  };
  const initWs = await readWaitState();
  let reqBefore = initWs.requests;
  let lastIdBefore = initWs.lastId;
  let openAttempts = 0;
  let cancelRecoveries = 0;
  const maxOpenRetries = Math.max(0, Number(openRetries) || 0);
  const windowPollMs = Math.max(1, Number(openPollMs) || 500);
  const cancelDelayMs = Math.max(0, Number(cancelledRetryDelayMs) || 0);
  const name = path.basename(projectPath);
  const readDialogState = async () => {
    const snap = await guest.ev(DIALOG_STATE_EXPR);
    if (!snap) return null;
    const row = Array.isArray(snap.rows) ? snap.rows.find((r) => r.name === name) : null;
    return {
      open: Boolean(snap.open),
      rowPresent: Boolean(row),
      ariaSelected: row ? row.ariaSelected : null,
      status: snap.status ?? '',
      statusError: Boolean(snap.statusError),
    };
  };
  await guest.focusDesktop();
  await guest.ctrl('KeyO', 'o', 79);

  for (;;) {
    let box = null;
    let lastOpenAt = Date.now();
    const t0 = Date.now();
    while (!box && Date.now() - t0 < openTimeoutMs) {
      box = await guest.ev(WINDOW);
      if (box) break;
      if (openAttempts < maxOpenRetries) {
        const elapsedSinceOpen = Date.now() - lastOpenAt;
        if (elapsedSinceOpen >= Math.min(cancelDelayMs, openRetryDelayMs)) {
          const ws = await readWaitState();
          const settledCancelled =
            ws.requests > reqBefore &&
            ws.lastId !== null &&
            ws.lastId !== lastIdBefore &&
            ws.open === false &&
            (ws.lastOutcome === 'cancelled' || ws.lastOutcome === 'refused');
          const focusSlip = ws.requests === reqBefore && elapsedSinceOpen >= openRetryDelayMs;
          if (settledCancelled || focusSlip) {
            const st = typeof guest.state === 'function' ? await guest.state().catch(() => null) : null;
            if (st?.state === 'error' || st?.state === 'exited') break;
            const dismissed = await dismissProblems(guest);
            if (dismissed || st?.state === 'engine-idle') {
              lastOpenAt = Date.now();
              reqBefore = ws.requests;
              lastIdBefore = ws.lastId;
              openAttempts++;
              if (settledCancelled) cancelRecoveries++;
              await guest.focusDesktop();
              await guest.ctrl('KeyO', 'o', 79);
              continue;
            }
            if (focusSlip) lastOpenAt = Date.now();
          }
        }
      }
      await sleep(windowPollMs);
    }
    if (!box) {
      const diag = await guest.ev(FILE_DLG_DIAG_EXPR).catch((e) => String(e?.message ?? e));
      throw new Error(`no file manager window (#fx-input-files) ${Math.round(openTimeoutMs / 1000)} s after Ctrl+O: ${JSON.stringify(diag)}`);
    }
    await waitListing(guest);
    let closed = false;
    if (!(await guest.ev(WINDOW))) {
      closed = true;
    } else {
      await uploadToWindow(guest, cdp, [projectPath]);
    }
    const attempts = Math.max(1, Number(confirmRetries) || 1);
    let usedAttempt = 0;
    let okPressedCount = 0;
    let lastState = null;
    // Snapshot #fx-status right before the first #fx-ok press with the row selected: Explorer.choose() never clears an earlier error on success, so only a new/changed data-error="1" after selected Open counts as a rejection.
    let okBaseline = null;
    const hasFreshError = (st) =>
      Boolean(st?.statusError) && (!okBaseline?.statusError || st.status !== okBaseline.status);
    const waitForRow = async () => {
      let st = await readDialogState();
      lastState = st;
      if (st && st.open === false) return { closed: true, state: st };
      if (st?.rowPresent) return { closed: false, state: st };
      const waitRowDeadline = Date.now() + closeWaitMs;
      while (Date.now() < waitRowDeadline) {
        await sleep(pollMs);
        st = await readDialogState();
        lastState = st;
        if (st && st.open === false) return { closed: true, state: st };
        if (st?.rowPresent) break;
      }
      return { closed: false, state: st };
    };
    for (let attempt = 0; !closed && attempt < attempts; attempt++) {
      const pre = await waitForRow();
      if (pre.closed) {
        closed = true;
        break;
      }
      if (!pre.state?.rowPresent) continue;
      let beforeOk = pre.state;
      if (pre.state.ariaSelected !== 'true') {
        const pt = await rowPoint(guest, name);
        if (!pt) {
          const afterMissing = await readDialogState();
          lastState = afterMissing;
          if (afterMissing && afterMissing.open === false) {
            closed = true;
            break;
          }
          continue;
        }
        await guest.move(pt);
        await guest.press(pt, 'left', 1, 0);
        beforeOk = await readDialogState();
        lastState = beforeOk;
        if (beforeOk && beforeOk.open === false) {
          closed = true;
          break;
        }
        // Never press #fx-ok unless the target row is actually selected; otherwise Explorer.choose() could submit another file or stale input value
        if (beforeOk?.ariaSelected !== 'true') {
          if (attempt + 1 < attempts) await sleep(pollMs);
          continue;
        }
      }
      if (beforeOk?.ariaSelected === 'true' && !okBaseline) {
        okBaseline = { status: beforeOk.status, statusError: Boolean(beforeOk.statusError) };
      }
      // Explorer.choose() guards `this.finished || this.busy`, so re-clicking #fx-ok is a no-op once answer() has started and only recovers an earlier ignored press
      const okClicked = await clickElement(guest, '#fx-ok');
      if (!okClicked) {
        const afterMissingOk = await readDialogState();
        lastState = afterMissingOk;
        if (afterMissingOk && afterMissingOk.open === false) {
          closed = true;
          break;
        }
        if (attempt + 1 < attempts) await sleep(pollMs);
        continue;
      }
      okPressedCount++;
      usedAttempt = attempt;
      const deadline = Date.now() + closeWaitMs;
      for (;;) {
        lastState = await readDialogState();
        if (lastState && lastState.open === false) {
          closed = true;
          break;
        }
        if (Date.now() >= deadline) break;
        await sleep(pollMs);
      }
      if (closed) break;
    }
    let settledLate = false;
    if (!closed && okPressedCount > 0 && lastState?.ariaSelected === 'true' && !hasFreshError(lastState)) {
      const settleDeadline = Date.now() + Math.max(0, Number(settleTimeoutMs) || 0);
      while (Date.now() < settleDeadline) {
        await sleep(pollMs);
        lastState = await readDialogState();
        if (lastState && lastState.open === false) {
          closed = true;
          settledLate = true;
          break;
        }
        if (hasFreshError(lastState)) break;
      }
    }
    const stillSettlingValidOpen = !closed && okPressedCount > 0 && lastState?.ariaSelected === 'true' && !hasFreshError(lastState);
    if (!closed && !stillSettlingValidOpen) {
      throw new Error(
        `file manager window did not close after ${attempts} attempts (${okPressedCount} Open presses) for ${name}: ${JSON.stringify({
          ariaSelected: lastState?.ariaSelected ?? null,
          rowPresent: lastState?.rowPresent ?? null,
          status: lastState?.status ?? '',
          statusError: Boolean(lastState?.statusError),
        })}`,
      );
    }
    if (closed) {
      const postWs = await readWaitState();
      const hasNewEntry = postWs.lastId !== null && postWs.lastId !== lastIdBefore;
      const validPayload =
        postWs.lastKind === 'open' &&
        typeof postWs.lastFiles === 'number' &&
        postWs.lastFiles >= 1 &&
        typeof postWs.lastBytes === 'number' &&
        (expectedBytes === 0 || postWs.lastBytes >= expectedBytes);
      if (hasNewEntry && postWs.lastOutcome === 'answered' && validPayload) {
        const notes = [];
        if (openAttempts > 0) notes.push(`Ctrl+O retry ${openAttempts}`);
        if (cancelRecoveries > 0) notes.push(`recovered ${cancelRecoveries} cancelled dialog(s)`);
        if (usedAttempt > 0) notes.push(`Open attempt ${usedAttempt + 1}`);
        if (settledLate) notes.push('settled after answer');
        log(`${name} uploaded into the file manager window, chosen and Open pressed${notes.length > 0 ? ` (${notes.join(', ')})` : ''}`);
        return box;
      }
      if (hasNewEntry && postWs.lastOutcome === 'answered' && !validPayload) {
        const diag = await guest.ev(FILE_DLG_DIAG_EXPR).catch((e) => String(e?.message ?? e));
        throw new Error(
          `file manager dialog #${postWs.lastId} answered with invalid payload for ${name} (kind=${JSON.stringify(postWs.lastKind)}, files=${postWs.lastFiles}, bytes=${postWs.lastBytes}, expectedBytes>=${expectedBytes}): ${JSON.stringify(diag)}`,
        );
      }
      const outcomeDesc = hasNewEntry ? postWs.lastOutcome : 'unsettled';
      const st = typeof guest.state === 'function' ? await guest.state().catch(() => null) : null;
      if (
        openAttempts < maxOpenRetries &&
        st?.state !== 'error' &&
        st?.state !== 'exited' &&
        (outcomeDesc === 'cancelled' || outcomeDesc === 'refused')
      ) {
        reqBefore = postWs.requests;
        lastIdBefore = postWs.lastId;
        openAttempts++;
        cancelRecoveries++;
        if (cancelDelayMs > 0) await sleep(cancelDelayMs);
        await dismissProblems(guest);
        await guest.focusDesktop();
        await guest.ctrl('KeyO', 'o', 79);
        continue;
      }
      const diag = await guest.ev(FILE_DLG_DIAG_EXPR).catch((e) => String(e?.message ?? e));
      const idTag = hasNewEntry ? ` #${postWs.lastId}` : '';
      throw new Error(
        `file manager dialog${idTag} closed with outcome "${outcomeDesc}" instead of "answered" for ${name}: ${JSON.stringify(diag)}`,
      );
    }
    const notes = [];
    if (openAttempts > 0) notes.push(`Ctrl+O retry ${openAttempts}`);
    if (cancelRecoveries > 0) notes.push(`recovered ${cancelRecoveries} cancelled dialog(s)`);
    if (usedAttempt > 0) notes.push(`Open attempt ${usedAttempt + 1}`);
    notes.push('dialog still settling');
    log(`${name} uploaded into the file manager window, chosen and Open pressed (${notes.join(', ')})`);
    return box;
  }
}

/** a press on an element of the page (its centre): the window's own buttons (#fx-ok, #fx-close) are pressed this way */
export async function clickElement(guest, selector) {
  const r = await guest.ev(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
  if (!r) return false;
  await guest.move(r);
  await guest.press(r, 'left', 1);
  return true;
}
