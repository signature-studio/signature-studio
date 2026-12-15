// The judge of the smoke scenario knob-right-click-permissions (Issue #1482): the menu opens in each of the three permission states, and nothing else happens.
// At a DPR where the knob's place is not calibrated (not 1 or 2: the place was measured at 1 and 2 only) the menu is not required; the counters still are.
import test from 'node:test';
import assert from 'node:assert/strict';
import { closeWelcome, GDPR, noThanks, WELCOME } from '../lib/flow.mjs';
import knob, {
  clearBlockers,
  collectWindowDiagnostics,
  ensureRackVisible,
  judgeKnob,
  positionNotes,
} from '../scenarios/smoke/knob-right-click-permissions.mjs';
import playlistDrag, { clearStartupModals, formatPlaylistDiagnostics } from '../scenarios/smoke/playlist-drag.mjs';

const state = (extra = {}) => ({ permission: 'prompt', menuShown: true, clipboardReads: 0, visibleStatusRegions: 0, permissionChanges: 0, ...extra });
const judgeWithDenied = (extra) => judgeKnob([state(), state({ permission: 'denied', ...extra }), state({ permission: 'granted' })]);
const noMenu = () => [state({ menuShown: false }), state({ permission: 'denied', menuShown: false }), state({ permission: 'granted', menuShown: false })];

test('the judge passes when the menu opens in each of the three states and nothing else happens', () => {
  assert.equal(judgeKnob([state(), state({ permission: 'denied' }), state({ permission: 'granted' })]), true);
});

test('a state without the menu fails, whichever state it is', () => {
  assert.equal(judgeKnob([state({ menuShown: false }), state({ permission: 'denied' }), state({ permission: 'granted' })]), false);
  assert.equal(judgeKnob([state(), state({ permission: 'denied', menuShown: false }), state({ permission: 'granted' })]), false);
  assert.equal(judgeKnob([state(), state({ permission: 'denied' }), state({ permission: 'granted', menuShown: false })]), false);
});

test('a clipboard read, a visible notice or a permission change fails the run, in any state', () => {
  assert.equal(judgeWithDenied({ clipboardReads: 1 }), false);
  assert.equal(judgeWithDenied({ visibleStatusRegions: 1 }), false);
  assert.equal(judgeWithDenied({ permissionChanges: 1 }), false);
});

test('a retried right click that opens the menu passes like a first one: the judge reads the state, not the number of clicks', () => {
  assert.equal(judgeWithDenied({ retried: true }), true);
});

test('fewer than the three states fails: nothing is judged on a partial run', () => {
  assert.equal(judgeKnob([state(), state({ permission: 'denied' })]), false);
  assert.equal(judgeKnob([]), false);
  assert.equal(judgeKnob([state()], 2.73), false);
});

test('at DPR 1 and 2 (calibrated) a state without the menu fails, whichever state it is', () => {
  for (const dpr of [1, 2]) {
    assert.equal(judgeKnob(noMenu(), dpr), false, `DPR ${dpr}`);
    assert.equal(judgeKnob([state(), state({ permission: 'denied', menuShown: false }), state({ permission: 'granted' })], dpr), false, `DPR ${dpr}`);
  }
});

test('at DPR 2.73 (not calibrated) no menu in any state passes when the counters are all 0', () => {
  assert.equal(judgeKnob(noMenu(), 2.73), true);
});

test('at DPR 2.73 a state with the menu is judged by its counters, and the states without it need no menu', () => {
  assert.equal(judgeKnob([state(), state({ permission: 'denied', menuShown: false }), state({ permission: 'granted', menuShown: false })], 2.73), true);
});

test('at DPR 2.73 a clipboard read, a visible notice or a permission change fails, with or without the menu', () => {
  assert.equal(judgeKnob(noMenu().map((r, i) => (i === 1 ? { ...r, clipboardReads: 1 } : r)), 2.73), false);
  assert.equal(judgeKnob([state({ visibleStatusRegions: 1, menuShown: false }), state({ permission: 'denied' }), state({ permission: 'granted' })], 2.73), false);
  assert.equal(judgeKnob([state(), state({ permission: 'denied' }), state({ permission: 'granted', permissionChanges: 1, menuShown: false })], 2.73), false);
});

test('the DPR of a run is 1 when none is given: the judge is the calibrated one', () => {
  assert.equal(judgeKnob(noMenu()), false);
});

test('the position note: at DPR 2.73 with no menu in any state, it says the place is unverified and what is judged', () => {
  assert.deepEqual(positionNotes(2.73, noMenu()), ['position-unverified at DPR 2.73: the menu did not open at the calibrated place; the clipboard counters are judged only (reads 0, status 0, permission changes 0)']);
});

test('the position note names the states without the menu when some of them opened it', () => {
  assert.deepEqual(positionNotes(2.73, [state(), state({ permission: 'denied', menuShown: false }), state({ permission: 'granted', menuShown: false })]), [
    'position-unverified at DPR 2.73: the menu did not open at the calibrated place in denied, granted; the clipboard counters are judged only (reads 0, status 0, permission changes 0)',
  ]);
});

test('no position note at DPR 1 and 2, or at 2.73 when the menu opened in every state', () => {
  assert.deepEqual(positionNotes(1, noMenu()), []);
  assert.deepEqual(positionNotes(2, noMenu()), []);
  assert.deepEqual(positionNotes(2.73, [state(), state({ permission: 'denied' }), state({ permission: 'granted' })]), []);
});

test('the knob scenario declares the DPRs its place is calibrated at: 4k-dpr1 and 4k-dpr2', () => {
  assert.deepEqual(knob.displays, ['4k-dpr1', '4k-dpr2']);
});

const dumpWithGdpr = (visible) => ({
  windows: [
    'lid 1 at (0, 0) 3840x2160 class "TFruityLoopsMainForm" title "FL Studio"',
    `child lid 42 parent lid 1 at (100, 100) 600x400 vis ${visible ? 1 : 0} class "${GDPR}" text "Usage data"`,
  ].join('\n'),
});

test('flow.mjs noThanks: skips click and sleep when TGDPRModule is hidden or absent, and verifies close when visible', async () => {
  // 1. Absent / hidden TGDPRModule -> 0 clicks, 0 desk() reads, fast false return
  let hiddenDesk = 0;
  let hiddenClicks = 0;
  const t0 = Date.now();
  const hiddenRes = await noThanks({
    async state() { return { state: 'engine-idle' }; },
    async ev() { return dumpWithGdpr(false); },
    async desk() { hiddenDesk++; return { x: 0, y: 0, w: 1920, h: 1080 }; },
    async clickCss() { hiddenClicks++; },
  }, { waitMs: 50, pollMs: 5, settleMs: 0 });
  assert.equal(hiddenRes, false);
  assert.equal(hiddenDesk, 0);
  assert.equal(hiddenClicks, 0);
  assert.ok(Date.now() - t0 < 500, 'must not wait 2500 ms when TGDPRModule is hidden');

  // 2. Visible TGDPRModule -> clicks exact offset, polls until closed, returns true
  let gdprVis = true;
  let pollsAfterClick = 0;
  const clicks = [];
  const visRes = await noThanks({
    async state() { return { state: 'engine-idle' }; },
    async ev() {
      if (clicks.length > 0 && ++pollsAfterClick >= 2) gdprVis = false;
      return dumpWithGdpr(gdprVis);
    },
    async desk() { return { x: 10, y: 20, w: 1800, h: 1000 }; },
    async clickCss(x, y) { clicks.push({ x, y }); },
  }, { waitMs: 500, pollMs: 5, settleMs: 0 });
  assert.equal(visRes, true);
  assert.deepEqual(clicks, [{ x: 10 + 900 + 75, y: 20 + 500 + 20 }]);
  assert.equal(gdprVis, false);

  // 3. Visible TGDPRModule that never closes -> returns false after bounded waitMs
  let stuckClicks = 0;
  const stuckRes = await noThanks({
    async state() { return { state: 'engine-idle' }; },
    async ev() { return dumpWithGdpr(true); },
    async desk() { return { x: 0, y: 0, w: 1920, h: 1080 }; },
    async clickCss() { stuckClicks++; },
  }, { waitMs: 25, pollMs: 5, settleMs: 0 });
  assert.equal(stuckRes, false);
  assert.equal(stuckClicks, 1);

  // 4. Engine already exited -> returns false without clicking or reading window table
  let exitedEv = 0;
  const exitedRes = await noThanks({
    async state() { return { state: 'exited' }; },
    async ev() { exitedEv++; return dumpWithGdpr(true); },
    async desk() { throw new Error('must not read desk on exited engine'); },
    async clickCss() { throw new Error('must not click on exited engine'); },
  }, { waitMs: 25, pollMs: 5, settleMs: 0 });
  assert.equal(exitedRes, false);
  assert.equal(exitedEv, 0);
});

test('flow.mjs closeWelcome: sends no stray Escape when TWelcomeWizard is absent or engine is error/exited, while keeping running/retries=1 intact', async () => {
  // 1. TWelcomeWizard already absent before attempt 0 -> 0 focusDesktop, 0 escape
  let absentFocus = 0;
  let absentEscape = 0;
  await closeWelcome({
    async state() { return { state: 'engine-idle' }; },
    async findWindow() { return null; },
    async focusDesktop() { absentFocus++; },
    async escape() { absentEscape++; },
  }, { retries: 3, waitMs: 20, pollMs: 5 });
  assert.equal(absentFocus, 0);
  assert.equal(absentEscape, 0);

  // 2. Engine exited / error before attempt 0 -> 0 focusDesktop, 0 escape
  for (const st of ['exited', 'error']) {
    let focus = 0;
    let esc = 0;
    await closeWelcome({
      async state() { return { state: st }; },
      async findWindow() { return { cls: WELCOME }; },
      async focusDesktop() { focus++; },
      async escape() { esc++; },
    }, { retries: 3, waitMs: 20, pollMs: 5 });
    assert.equal(focus, 0, st);
    assert.equal(esc, 0, st);
  }

  // 3. TWelcomeWizard closes during attempt 0 focusDesktop -> 0 escape
  let welcomePresent = true;
  let lateEsc = 0;
  await closeWelcome({
    async state() { return { state: 'engine-idle' }; },
    async findWindow(pred) { return welcomePresent ? [{ cls: WELCOME }].find(pred) ?? null : null; },
    async focusDesktop() { welcomePresent = false; },
    async escape() { lateEsc++; },
  }, { retries: 3, waitMs: 20, pollMs: 5 });
  assert.equal(lateEsc, 0);

  // 4. Running engine with TWelcomeWizard present and retries=1 -> sends single Escape
  let singleEsc = 0;
  await closeWelcome({
    async state() { return { state: 'running' }; },
    async findWindow(pred) { return [{ cls: WELCOME }].find(pred) ?? null; },
    async focusDesktop() {},
    async escape() { singleEsc++; },
  }, { retries: 1, waitMs: 20, pollMs: 5 });
  assert.equal(singleEsc, 1);

  // 5. findWindow rejects before attempt 0 -> 0 focusDesktop, 0 escape (never sends stray Escape on unknown Welcome state)
  let rejInitFocus = 0;
  let rejInitEsc = 0;
  await closeWelcome({
    async state() { return { state: 'engine-idle' }; },
    async findWindow() { throw new Error('evaluate: timeout 20000 ms: evaluate'); },
    async focusDesktop() { rejInitFocus++; },
    async escape() { rejInitEsc++; },
  }, { retries: 3, waitMs: 20, pollMs: 5 });
  assert.equal(rejInitFocus, 0);
  assert.equal(rejInitEsc, 0);

  // 6. findWindow succeeds initially then rejects after focusDesktop -> 0 escape
  let findCalls = 0;
  let rejPostEsc = 0;
  await closeWelcome({
    async state() { return { state: 'engine-idle' }; },
    async findWindow(pred) {
      findCalls++;
      if (findCalls === 1) return [{ cls: WELCOME }].find(pred) ?? null;
      throw new Error('evaluate: timeout 20000 ms: evaluate');
    },
    async focusDesktop() {},
    async escape() { rejPostEsc++; },
  }, { retries: 3, waitMs: 20, pollMs: 5 });
  assert.equal(findCalls, 2);
  assert.equal(rejPostEsc, 0);
});

test('knob-right-click-permissions clearBlockers: clears TGDPRModule, TDemucsForm, TMsgForm, TInAppShopForm and aborts on exited/error', async () => {
  // 1. Dismisses all 4 blocker classes cleanly
  let wins = [
    { lid: 1, cls: 'TFruityLoopsMainForm', title: 'FL Studio' },
    { lid: 2, cls: 'TDemucsForm', title: 'Remix' },
    { lid: 3, cls: 'TMsgForm', title: 'Notice' },
    { lid: 4, cls: 'TInAppShopForm', title: 'Trial' },
  ];
  let msgNeedsEnter = true;
  let escapes = 0;
  let enters = 0;
  const guest = {
    async state() { return { state: 'engine-idle' }; },
    async windows() { return wins; },
    async focusDesktop() {},
    async escape() {
      escapes++;
      if (wins.some((w) => w.cls === 'TDemucsForm')) {
        wins = wins.filter((w) => w.cls !== 'TDemucsForm');
      } else if (wins.some((w) => w.cls === 'TMsgForm')) {
        if (!msgNeedsEnter) wins = wins.filter((w) => w.cls !== 'TMsgForm');
      } else if (wins.some((w) => w.cls === 'TInAppShopForm')) {
        wins = wins.filter((w) => w.cls !== 'TInAppShopForm');
      }
    },
    async key(code) {
      if (code === 'Enter') {
        enters++;
        msgNeedsEnter = false;
        wins = wins.filter((w) => w.cls !== 'TMsgForm');
      }
    },
    async waitFor(pred) { return (await pred()) ? true : null; },
  };
  const res = await clearBlockers(guest, 0, {
    clearProblemsFn: async () => 1,
    noThanksFn: async () => true,
    waitGoneMs: 20,
  });
  assert.deepEqual(res, { problems: 1, remix: true, gdpr: true, msgForms: 1, shopForms: 1, stopped: null });
  assert.equal(escapes, 3);
  assert.equal(enters, 1);

  // 2. Engine already exited -> aborts immediately without calling clearProblems/noThanks/escape
  let touched = false;
  const stoppedRes = await clearBlockers({
    async state() { return { state: 'exited' }; },
    async windows() { touched = true; return []; },
    async focusDesktop() { touched = true; },
    async escape() { touched = true; },
  }, 0, {
    clearProblemsFn: async () => { touched = true; return 0; },
    noThanksFn: async () => { touched = true; return false; },
  });
  assert.equal(stoppedRes.stopped, 'exited');
  assert.equal(touched, false);
});

test('knob-right-click-permissions ensureRackVisible: preserves visible TStepSeqForm and restores hidden TStepSeqForm via F6', async () => {
  const makeTable = (rackVis) => ({
    top: [{ lid: 1, x: 0, y: 0, w: 3840, h: 2160, cls: 'TFruityLoopsMainForm', title: 'FL Studio' }],
    children: [{ lid: 10, parent: 1, x: 320, y: 100, w: 499, h: 246, vis: rackVis, cls: 'TStepSeqForm', text: 'Channel rack' }],
  });

  // 1. Already visible -> 0 F6 presses
  let f6Already = 0;
  const visRes = await ensureRackVisible({
    async state() { return { state: 'engine-idle' }; },
    async focusDesktop() {},
    async key() { f6Already++; },
  }, { windowTableFn: async () => makeTable(true), sleepFn: async () => {}, waitMs: 50, pollMs: 5 });
  assert.equal(visRes.visible, true);
  assert.equal(visRes.restored, false);
  assert.deepEqual(visRes.rect, { x: 320, y: 100, w: 499, h: 246 });
  assert.equal(f6Already, 0);

  // 2. Hidden -> focuses desktop, presses F6, verifies visible
  let rackVis = false;
  const keys = [];
  let focusCalls = 0;
  const restoredRes = await ensureRackVisible({
    async state() { return { state: 'engine-idle' }; },
    async focusDesktop() { focusCalls++; },
    async key(code) { keys.push(code); if (code === 'F6') rackVis = true; },
  }, { windowTableFn: async () => makeTable(rackVis), sleepFn: async () => {}, waitMs: 100, pollMs: 5 });
  assert.equal(restoredRes.visible, true);
  assert.equal(restoredRes.restored, true);
  assert.equal(focusCalls, 1);
  assert.deepEqual(keys, ['F6']);

  // 3. Engine exited -> aborts without F6
  let exitedKey = 0;
  const exitedRes = await ensureRackVisible({
    async state() { return { state: 'exited' }; },
    async focusDesktop() {},
    async key() { exitedKey++; },
  }, { windowTableFn: async () => makeTable(false), sleepFn: async () => {} });
  assert.equal(exitedRes.stopped, 'exited');
  assert.equal(exitedKey, 0);

  // 4. Initial windowTable read error -> propagates without pressing toggle key F6 (never hides a visible rack on unknown state)
  let errFocus = 0;
  let errKey = 0;
  await assert.rejects(
    ensureRackVisible({
      async state() { return { state: 'engine-idle' }; },
      async focusDesktop() { errFocus++; },
      async key() { errKey++; },
    }, {
      windowTableFn: async () => { throw new Error('evaluate: timeout 20000 ms: evaluate'); },
      sleepFn: async () => {},
    }),
    /timeout 20000 ms/,
  );
  assert.equal(errFocus, 0, 'must not focusDesktop when initial windowTable read fails');
  assert.equal(errKey, 0, 'must not press toggle key F6 when initial windowTable read fails');

  // 5. Post-F6 windowTable read error -> propagates instead of masking as hidden
  let pollCalls = 0;
  await assert.rejects(
    ensureRackVisible({
      async state() { return { state: 'engine-idle' }; },
      async focusDesktop() {},
      async key() {},
    }, {
      windowTableFn: async () => {
        pollCalls++;
        if (pollCalls === 1) return makeTable(false);
        throw new Error('evaluate: timeout 20000 ms: evaluate');
      },
      sleepFn: async () => {},
      waitMs: 50,
      pollMs: 5,
    }),
    /timeout 20000 ms/,
  );
  assert.equal(pollCalls, 2);
});

test('knob-right-click-permissions collectWindowDiagnostics & run() early exit on exited engine record window diagnostics', async () => {
  const dump = {
    top: [
      { lid: 1, x: 0, y: 0, w: 3840, h: 2160, cls: 'TFruityLoopsMainForm', title: 'FL Studio' },
      { lid: 9, x: 400, y: 300, w: 500, h: 200, cls: 'TMsgForm', title: 'Confirm' },
    ],
    children: [
      { lid: 10, parent: 1, x: 320, y: 100, w: 499, h: 246, vis: false, cls: 'TStepSeqForm', text: 'Channel rack' },
    ],
  };
  const diag = await collectWindowDiagnostics(
    { async state() { return { state: 'engine-idle' }; } },
    { windowTableFn: async () => dump },
  );
  assert.equal(diag.engineState, 'engine-idle');
  assert.equal(diag.rack.visible, false);
  assert.match(diag.summary, /engineState=engine-idle/);
  assert.match(diag.summary, /TStepSeqForm=\{visible:false,rect:320,100,499x246\}/);
  assert.match(diag.summary, /TMsgForm\("Confirm" 500x200\)/);

  // Full knob.run() early-exit test: engine transitions to exited during the first permission state -> skips denied/granted
  let engineSt = 'engine-idle';
  let rightClickCount = 0;
  const cdpCalls = [];
  const mockDumpText = [
    'lid 1 at (0, 0) 3840x2160 class "TFruityLoopsMainForm" title "Default.flp - FL Studio"',
    'child lid 10 parent lid 1 at (320, 100) 499x246 vis 1 class "TStepSeqForm" text "Channel rack"',
  ].join('\n');
  let stateReads = 0;
  const guest = {
    async state() {
      stateReads++;
      return { state: engineSt, title: stateReads === 1 ? 'Welcome' : 'Default.flp - FL Studio' };
    },
    async windows() { return [{ lid: 1, x: 0, y: 0, w: 3840, h: 2160, cls: 'TFruityLoopsMainForm', title: 'Default.flp - FL Studio' }]; },
    async findWindow(pred) {
      const wins = await this.windows();
      return wins.find(pred) ?? null;
    },
    async ev() { return { windows: mockDumpText }; },
    async focusDesktop() {},
    async guestPerCss() { return 1; },
    async rightClick() {
      rightClickCount++;
      engineSt = 'exited';
    },
    async escape() {},
    async key() {},
    async waitFor(pred) { return (await pred()) ? true : null; },
  };
  const page = {
    async evaluate(fn) {
      if (typeof fn === 'string') return true;
      const src = String(fn);
      if (src.includes('devicePixelRatio')) return 1;
      if (src.includes('__e2eClip')) return { read: 0, readText: 0 };
      if (src.includes('__e2eToast')) return { visible: 0, ids_visible: [] };
      if (src.includes('permissions.query')) return { read: 'prompt', write: 'prompt' };
      return null;
    },
  };
  const browserCdp = {
    async send(method, params) { cdpCalls.push({ method, params }); },
  };
  const res = await knob.run({
    guest,
    page,
    browserCdp,
    browserContextId: 'ctx-1',
    origin: 'http://127.0.0.1:8787',
    log: () => {},
  });
  assert.equal(res.ok, false);
  assert.equal(res.engineState, 'exited');
  assert.equal(rightClickCount, 1, 'must exit loop immediately on exited engine instead of continuing denied/granted');
  assert.equal(
    cdpCalls.some((c) => c.params?.permission?.name === 'clipboard-read' || c.params?.permission?.name === 'clipboard-write'),
    false,
    'must not advance to denied/granted clipboard permissions after exited',
  );
  assert.ok(res.notes.some((n) => n.includes('early exit after prompt rightClick (exited)') && n.includes('diag: engineState=exited')));
});

test('playlist-drag clearStartupModals & formatPlaylistDiagnostics: clears modals, exits early on exited, and formats window diagnostics', async () => {
  assert.equal(playlistDrag.expectFail, null);
  let wins = [
    { lid: 1, cls: 'TFruityLoopsMainForm', title: 'FL Studio' },
    { lid: 2, cls: 'TMsgForm', title: 'Info' },
    { lid: 3, cls: 'TInAppShopForm', title: 'Shop' },
    { lid: 4, cls: 'TDemucsForm', title: 'Remix' },
  ];
  const cleared = await clearStartupModals({
    async state() { return { state: 'engine-idle' }; },
    async windows() { return wins; },
    async focusDesktop() {},
    async escape() {
      for (const cls of ['TDemucsForm', 'TMsgForm', 'TInAppShopForm']) {
        if (wins.some((w) => w.cls === cls)) {
          wins = wins.filter((w) => w.cls !== cls);
          return;
        }
      }
    },
    async key() {},
    async waitFor(pred) { return (await pred()) ? true : null; },
  }, { noThanksFn: async () => true, waitGoneMs: 20 });
  assert.deepEqual(cleared, { gdpr: true, remix: true, msgForms: 1, shopForms: 1, stopped: null });

  const stopped = await clearStartupModals({
    async state() { return { state: 'error' }; },
    async windows() { throw new Error('must not inspect windows on error state'); },
  });
  assert.equal(stopped.stopped, 'error');

  const diag = await formatPlaylistDiagnostics(
    { async state() { return { state: 'engine-idle' }; } },
    {
      windowTableFn: async () => ({
        top: [{ lid: 1, x: 0, y: 0, w: 3840, h: 2160, cls: 'TFruityLoopsMainForm', title: 'FL Studio' }],
        children: [{ lid: 20, parent: 1, x: 500, y: 60, w: 1200, h: 800, vis: true, cls: 'TEventEditForm', text: 'Playlist - Arrangement' }],
      }),
    },
  );
  assert.match(diag, /engineState=engine-idle/);
  assert.match(diag, /Playlist=\{visible:true,rect:500,60,1200x800\}/);
  assert.match(diag, /TFruityLoopsMainForm/);
});
