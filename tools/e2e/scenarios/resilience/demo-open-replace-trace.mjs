// resilience/demo-open-replace-trace (Issue #2568): a diagnostic of resilience/demo-open-replace-50 (PM triage of #2441), not a judge. The column is the 50's, stage by stage:
// the demo song DEDZII - NIGHT TERROR is opened (Ctrl+O, the file box: its row chosen, its Open pressed), the answer of the box is waited for (the box is gone), the
// project's open is waited for, the Problems box is closed, and File > New (Ctrl+N) puts the empty project back. Three cycles at most.
// Each stage is recorded when it ends: the engine's state, the visible windows, fileDlg's requests, open and history tail, #fx-input-files, the page log lines about
// filedlg, exit, abort and cancel (the last 8), and the keys and clicks the scenario sent (their kinds and times). The file box's time to come (ms, 40 s at most) and
// what closed it (the harness' input, the page's answer, or 「区別できない」) are recorded too. The exit code is recorded when the page gives it; a signal is not published (null).
// A stage that does not end as the column needs it halts the column, and the stages after it are not run: the engine is error or exited, the file box does not come,
// or it is still up 10 s after its Open. Nothing is judged: ok is true when no read failed while the engine ran; a read that fails after the engine has ended is recorded
// apart (readErrorsAfterStop), since the stop is what is recorded, not a failure.
import fs from 'node:fs';
import path from 'node:path';
import { defineScenario } from '../../lib/scenario.mjs';
import { resetProject, windowTable } from '../../lib/common.mjs';
import { clickElement, clickRow, dismissProblems, sleep, uploadToWindow, waitListing, waitProjectOpen, WINDOW } from '../../lib/flow.mjs';
import { DEMO_PROJECT, startIfStopped, stateName } from '../../lib/resilience.mjs';

const CYCLES = 3;
const STAGES = ['open', 'answer', 'opened', 'problems', 'new'];
const BOX_WAIT_MS = 40000;
const ANSWER_WAIT_MS = 10000;
const OPEN_WAIT_MS = 120000;
const ROW_WAIT_MS = 2000;
const LOG_LINES = 8;
const HISTORY_TAIL = 3;

const FILE_DLG_EXPR = `(() => { const fd = window.__app?.fileDlg; const hist = Array.isArray(fd?.history) ? fd.history : []; return { requests: Array.isArray(fd?.requests) ? fd.requests.length : null, open: typeof fd?.open === 'boolean' ? fd.open : null, historyTail: hist.slice(-${HISTORY_TAIL}) }; })()`;
const PAGE_LOG_EXPR = `(() => { const a = window.__app; return a && typeof a.pageLog === 'function' ? a.pageLog() : null; })()`;
const rowSelectedExpr = (name) => `(() => { const r = document.querySelector(${JSON.stringify(`#fx-list [data-name="${name}"]`)}); return r ? r.getAttribute('aria-selected') : null; })()`;

/** the keys and clicks the scenario sends (the guest's own events: a key down, a button press; not the moves or the releases), with their time */
function recordInputs(guest, col) {
  const send = guest.send;
  guest.send = function (method, params = {}) {
    if (method === 'Input.dispatchKeyEvent' && params.type === 'rawKeyDown') {
      col.inputs.push({ at: Date.now(), kind: `key ${params.key}${params.modifiers & 2 ? ' (Ctrl)' : ''}` });
    } else if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
      col.inputs.push({ at: Date.now(), kind: `click ${params.button} x${params.clickCount}` });
    }
    return send.call(this, method, params);
  };
  return () => { delete guest.send; };
}

async function lastHistoryId(guest) {
  const fd = await guest.ev(FILE_DLG_EXPR).catch(() => null);
  const h = fd?.historyTail?.[fd.historyTail.length - 1];
  return h ? h.id : null;
}

const isEnded = (s) => s?.state === 'error' || s?.state === 'exited';

/** what the page shows now; a read that does not answer is recorded (its field is null): in col.readErrors while the engine runs, in col.readErrorsAfterStop when the engine has ended */
async function snapshot(guest, col) {
  const failed = [];
  const read = async (what, fn) => {
    try {
      return { value: await fn(), error: null };
    } catch (e) {
      const error = `${what}: ${String(e?.message ?? e).slice(0, 200)}`;
      failed.push(error);
      return { value: null, error };
    }
  };
  const st = await read('state', () => guest.state());
  const table = await read('windows', () => windowTable(guest));
  const fd = await read('fileDlg', () => guest.ev(FILE_DLG_EXPR));
  const fx = await read('fx-input-files', () => guest.ev(WINDOW));
  const log = await read('pageLog', () => guest.ev(PAGE_LOG_EXPR));
  if (failed.length) {
    const now = await guest.state().catch(() => null);
    (isEnded(st.value) || isEnded(now) ? col.readErrorsAfterStop : col.readErrors).push(...failed);
  }
  const s = st.value;
  const visible = table.value
    ? [...table.value.top, ...table.value.children.filter((c) => c.vis)].map((w) => ({ cls: w.cls, name: String(w.title ?? w.text ?? '').slice(0, 60) }))
    : null;
  const lines = Array.isArray(log.value)
    ? log.value.filter((l) => /filedlg|exit|abort|cancel/i.test(String(l))).slice(-LOG_LINES).map((l) => String(l).slice(0, 160))
    : null;
  return {
    engine: s?.state ?? (st.error ? 'unreadable' : null),
    title: s?.title ?? null,
    exit: s?.exit ? { code: s.exit.code ?? null, reason: s.exit.reason ?? null, signal: null } : null,
    windows: visible,
    fileDlg: fd.value,
    fxInputFiles: fx.error ? null : Boolean(fx.value),
    pageLog: lines,
  };
}

/** what closed the file box, from the harness' last input while it was up and the page's answer (a history entry made since it came) */
function closeReason(input, outcome) {
  if (input && outcome) return `ハーネスの入力（${input.kind}）の後、ページが ${outcome} と応答`;
  if (outcome) return `ページの応答（${outcome}）。箱が出てからハーネスの入力はない`;
  if (input) return `区別できない（入力「${input.kind}」の後に閉じたが、ページの応答は履歴にない）`;
  return '区別できない（入力も応答もない）';
}

const STAGE = {
  /** File > Open: Ctrl+O, then the file box is waited for (40 s at most, or until the engine stops); its row is chosen and its Open pressed */
  async open({ guest, cdp, demo, col }) {
    const name = path.basename(demo);
    let actionError = null, appearedMs = null, waitEnded = null, selected = null, ctrlAt = Date.now();
    try {
      await dismissProblems(guest);
      await guest.focusDesktop();
      ctrlAt = Date.now();
      await guest.ctrl('KeyO', 'o', 79);
      for (;;) {
        if (await guest.ev(WINDOW).catch(() => null)) { appearedMs = Date.now() - ctrlAt; break; }
        const s = await stateName(guest);
        if (s === 'error' || s === 'exited') { waitEnded = `the engine is ${s}`; break; }
        if (Date.now() - ctrlAt >= BOX_WAIT_MS) { waitEnded = `${BOX_WAIT_MS} ms`; break; }
        await sleep(250);
      }
      if (appearedMs !== null) {
        col.boxUpAt = Date.now();
        col.historyIdAtBox = await lastHistoryId(guest);
        await waitListing(guest);
        await uploadToWindow(guest, cdp, [demo]);
        await clickRow(guest, name);
        const t0 = Date.now();
        selected = null;
        while (Date.now() - t0 < ROW_WAIT_MS) {
          selected = await guest.ev(rowSelectedExpr(name)).catch(() => null);
          if (selected === 'true') break;
          await sleep(150);
        }
        if (selected === 'true') await clickElement(guest, '#fx-ok');
        else actionError = `the row is not selected (aria-selected ${JSON.stringify(selected)}): Open is not pressed`;
      }
    } catch (e) {
      actionError = String(e?.message ?? e).slice(0, 300);
    }
    return {
      fields: { box: { appearedMs, waitedMs: Date.now() - ctrlAt, waitEnded, openPressed: selected === 'true' } },
      halt: appearedMs === null ? 'the file box does not come' : null,
      actionError,
    };
  },

  /** the file box is waited for to be gone (10 s at most): what closed it, the harness' input or the page's answer */
  async answer({ guest, col }) {
    const t0 = Date.now();
    let closedMs = null;
    while (Date.now() - t0 < ANSWER_WAIT_MS) {
      if (!(await guest.ev(WINDOW).catch(() => 'unreadable'))) { closedMs = Date.now() - t0; break; }
      await sleep(300);
    }
    const closedAt = Date.now();
    const input = [...col.inputs].reverse().find((i) => col.boxUpAt !== null && i.at >= col.boxUpAt && i.at <= closedAt) ?? null;
    const fd = await guest.ev(FILE_DLG_EXPR).catch(() => null);
    const last = fd?.historyTail?.[fd.historyTail.length - 1] ?? null;
    const outcome = last && last.id !== col.historyIdAtBox ? last.outcome : null;
    return {
      fields: {
        answer: {
          closedMs,
          stillUp: closedMs === null,
          reason: closedMs === null ? 'まだ開いている' : closeReason(input, outcome),
          lastInput: input ? input.kind : null,
          pageOutcome: outcome,
        },
      },
      halt: closedMs === null ? 'the file box is still up 10 s after its Open' : null,
      actionError: null,
    };
  },

  /** the project's open is waited for (the demo song's title, as demo-open-replace-50 waits: the Problems box is dismissed while waiting) */
  async opened({ guest, empty }) {
    const t0 = Date.now();
    const end = await waitProjectOpen(guest, empty, OPEN_WAIT_MS, { dismissProblemsOnWait: true });
    return {
      fields: { project: { opened: end.opened === true, endState: end.state ?? null, waitedMs: Date.now() - t0, dismissedProblems: end.dismissedProblems ?? null } },
      halt: null,
      actionError: null,
    };
  },

  /** the Problems box, if it is up, is closed (the harness' click; Enter and Escape when it stays) */
  async problems({ guest, col }) {
    const from = col.inputs.length;
    const wasUp = await dismissProblems(guest);
    const inputs = col.inputs.slice(from).map((i) => i.kind);
    return {
      fields: { problems: { wasUp, closedBy: wasUp ? (inputs.length ? `ハーネスの入力（${inputs.join(', ')}）` : '区別できない（入力はないが箱は出ていた）') : null } },
      halt: null,
      actionError: null,
    };
  },

  /** File > New: the empty project comes back (its title, the engine idle) */
  async new({ guest, empty }) {
    const reset = await resetProject(guest);
    const s = await guest.state().catch(() => null);
    return {
      fields: { new: { form: reset.form, replaced: s?.title === empty && s?.state === 'engine-idle' } },
      halt: null,
      actionError: null,
    };
  },
};

async function runStage(name, ctx) {
  const { guest, col, cycle } = ctx;
  const from = col.inputs.length;
  const startedMs = Date.now() - col.t0;
  let out = { fields: {}, halt: null, actionError: null };
  try {
    out = await STAGE[name](ctx);
  } catch (e) {
    out.actionError = String(e?.message ?? e).slice(0, 300);
  }
  const snap = await snapshot(guest, col);
  const halt = out.halt ?? (snap.engine === 'error' || snap.engine === 'exited' ? `the engine is ${snap.engine}` : null);
  return {
    cycle,
    stage: name,
    startedMs,
    endedMs: Date.now() - col.t0,
    inputs: col.inputs.slice(from).map((i) => ({ atMs: i.at - col.t0, kind: i.kind })),
    ...out.fields,
    ...snap,
    actionError: out.actionError,
    halt,
  };
}

export default defineScenario({
  id: 'resilience/demo-open-replace-trace',
  covers: [],
  displays: ['4k-dpr1'],
  expectFail: null,
  async run({ guest, cdp, page, repo, log }) {
    await startIfStopped(guest, page, log);
    const demo = path.join(repo, 'lift', 'out-app', 'host', 'resources', DEMO_PROJECT);
    if (!fs.existsSync(demo)) return { ok: false, engineState: await stateName(guest), notes: [`no demo song at ${demo}`] };
    const col = { t0: Date.now(), inputs: [], readErrors: [], readErrorsAfterStop: [], stages: [], boxUpAt: null, historyIdAtBox: null };
    let empty = null;
    try {
      empty = (await guest.state())?.title ?? null;
    } catch (e) {
      col.readErrors.push(`state: ${String(e?.message ?? e).slice(0, 200)}`);
    }
    const restore = recordInputs(guest, col);
    let halt = null;
    try {
      await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {});
      for (let cycle = 1; cycle <= CYCLES && !halt; cycle++) {
        for (const name of STAGES) {
          const rec = await runStage(name, { guest, cdp, demo, empty, col, cycle });
          col.stages.push(rec);
          log(`cycle ${cycle} ${name}: engine ${rec.engine}, box ${JSON.stringify(rec.box ?? rec.answer ?? null)}, halt ${rec.halt ?? 'none'}`);
          if (rec.halt) {
            halt = { cycle, stage: name, reason: rec.halt };
            break;
          }
        }
      }
    } finally {
      restore();
    }
    const notes = [
      `${col.stages.length} stage(s) run, cycles up to ${CYCLES}; started ${new Date(col.t0).toISOString()}; halt: ${halt ? `cycle ${halt.cycle} ${halt.stage}: ${halt.reason}` : 'none'}; read errors ${col.readErrors.length} (after the engine ended: ${col.readErrorsAfterStop.length})`,
      ...col.stages.map((s) => JSON.stringify(s)),
    ];
    return {
      ok: col.readErrors.length === 0,
      engineState: await stateName(guest),
      notes,
      results: { startedAt: new Date(col.t0).toISOString(), cycles: CYCLES, halt, readErrors: col.readErrors, readErrorsAfterStop: col.readErrorsAfterStop, stages: col.stages },
    };
  },
});
