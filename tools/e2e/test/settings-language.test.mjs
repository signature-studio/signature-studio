// Unit tests for tools/e2e/lib/settings.mjs localized post-reload tab/panel lookup (Refs #2303):
// verifies panelAtOnActiveSheet, goTab({ anyCaption, panelCount }), and languageRun pass when
// post-reload captions are localized and pixels differ from English, and fail closed when pixels
// are unchanged, panels are missing/mismatched/off-screen, or the active sheet does not match General.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDump } from '../lib/dump.mjs';
import { POPUP } from '../lib/common.mjs';
import { TAB_CLICK, goTab, languageRun, panelAtOnActiveSheet, panelsOf } from '../lib/settings.mjs';

const GENERAL_PANELS_EN = [
  { lid: 182, x: 24, y: 993, w: 608, h: 60, text: 'System' },
  { lid: 183, x: 24, y: 16, w: 608, h: 339, text: 'Display (requires a restart to take effect)' },
  { lid: 184, x: 24, y: 1643, w: 608, h: 273, text: 'Advanced' },
  { lid: 185, x: 24, y: 1185, w: 608, h: 450, text: 'Miscellaneous' },
  { lid: 186, x: 24, y: 520, w: 608, h: 187, text: 'Input' },
  { lid: 187, x: 24, y: 1061, w: 608, h: 116, text: 'Updates and privacy' },
  { lid: 188, x: 24, y: 363, w: 608, h: 149, text: 'Language (requires a restart to take effect)' },
  { lid: 189, x: 24, y: 894, w: 608, h: 91, text: 'Hints and warnings' },
  { lid: 190, x: 24, y: 715, w: 608, h: 171, text: 'Undo history' },
];

const MIDI_PANELS = [
  { lid: 25, x: 24, y: 8, w: 608, h: 280, text: 'Output' },
  { lid: 26, x: 24, y: 296, w: 608, h: 386, text: 'Input' },
  { lid: 174, x: 24, y: 690, w: 608, h: 83, text: 'External sync' },
];

const AUDIO_PANELS = [
  { lid: 177, x: 24, y: 438, w: 608, h: 141, text: 'Mixer' },
  { lid: 178, x: 24, y: 16, w: 608, h: 324, text: 'Input / output' },
  { lid: 180, x: 24, y: 348, w: 608, h: 82, text: 'CPU' },
];

const SETTINGS_WIN = { lid: 22, x: 100, y: 40, w: 668, h: 900 };
const SELECTOR = { lid: 23, x: 5, y: 33, w: 658, h: 32 };
const SHEET_OFFSET = { x: 5, y: 70, w: 658, h: 820 };

function makeSettingsDump({
  settingsOpen = true,
  activeTab = 'MIDI',
  generalCaption = 'General',
  languageCaption = 'Language (requires a restart to take effect)',
  generalPanels = GENERAL_PANELS_EN,
  extraVisibleSheet = false,
  popup = null,
} = {}) {
  const lines = ['lid 1 at (0, 0) 900x1000 vis 1 class "TFruityLoopsMainForm" title "FL Studio"'];
  if (settingsOpen) {
    lines.push(
      `lid ${SETTINGS_WIN.lid} at (${SETTINGS_WIN.x}, ${SETTINGS_WIN.y}) ${SETTINGS_WIN.w}x${SETTINGS_WIN.h} vis 1 class "TMIDIForm" title "Settings - ${activeTab}"`,
    );
    lines.push(
      `child lid ${SELECTOR.lid} parent lid ${SETTINGS_WIN.lid} at (${SELECTOR.x}, ${SELECTOR.y}) ${SELECTOR.w}x${SELECTOR.h} vis 1 class "TQuickSheetSelector" text ""`,
    );
    const midiVis = activeTab === 'MIDI' || extraVisibleSheet ? 1 : 0;
    const audioVis = activeTab === 'Audio' ? 1 : 0;
    const generalVis = activeTab === 'General' ? 1 : 0;
    lines.push(
      `child lid 24 parent lid ${SETTINGS_WIN.lid} at (${SHEET_OFFSET.x}, ${SHEET_OFFSET.y}) ${SHEET_OFFSET.w}x${SHEET_OFFSET.h} vis ${midiVis} class "TVectorSheet" text "MIDI"`,
    );
    for (const p of MIDI_PANELS) {
      lines.push(
        `child lid ${p.lid} parent lid 24 at (${p.x}, ${p.y}) ${p.w}x${p.h} vis ${midiVis} class "TVectorPanel" text "${p.text}"`,
      );
    }
    lines.push(
      `child lid 176 parent lid ${SETTINGS_WIN.lid} at (${SHEET_OFFSET.x}, ${SHEET_OFFSET.y}) ${SHEET_OFFSET.w}x${SHEET_OFFSET.h} vis ${audioVis} class "TVectorSheet" text "Audio"`,
    );
    for (const p of AUDIO_PANELS) {
      lines.push(
        `child lid ${p.lid} parent lid 176 at (${p.x}, ${p.y}) ${p.w}x${p.h} vis ${audioVis} class "TVectorPanel" text "${p.text}"`,
      );
    }
    lines.push(
      `child lid 181 parent lid ${SETTINGS_WIN.lid} at (${SHEET_OFFSET.x}, ${SHEET_OFFSET.y}) ${SHEET_OFFSET.w}x${SHEET_OFFSET.h} vis ${generalVis} class "TVectorSheet" text "${generalCaption}"`,
    );
    for (const p of generalPanels) {
      const text = p.lid === 188 ? languageCaption : p.text;
      lines.push(
        `child lid ${p.lid} parent lid 181 at (${p.x}, ${p.y}) ${p.w}x${p.h} vis ${generalVis} class "TVectorPanel" text "${text}"`,
      );
    }
  }
  if (popup) {
    lines.push(`lid ${popup.lid} at (${popup.x}, ${popup.y}) ${popup.w}x${popup.h} vis 1 class "${POPUP}" title ""`);
  }
  return lines.join('\n');
}

function makePic(w, h, fill = [28, 30, 34, 255]) {
  const stride = w * 4;
  const bytes = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * stride + 4 * x;
      bytes[i] = fill[0];
      bytes[i + 1] = fill[1];
      bytes[i + 2] = fill[2];
      bytes[i + 3] = fill[3];
    }
  }
  return { w, h, stride, bytes };
}

function paintRect(pic, r, rgba) {
  const bytes = Buffer.from(pic.bytes);
  const x0 = Math.max(0, Math.floor(r.x));
  const y0 = Math.max(0, Math.floor(r.y));
  const x1 = Math.min(pic.w, Math.ceil(r.x + r.w));
  const y1 = Math.min(pic.h, Math.ceil(r.y + r.h));
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * pic.stride + 4 * x;
      bytes[i] = rgba[0];
      bytes[i + 1] = rgba[1];
      bytes[i + 2] = rgba[2];
      bytes[i + 3] = rgba[3];
    }
  }
  return { ...pic, bytes };
}

function picToDump(pic) {
  return { width: pic.w, height: pic.h, base64: pic.bytes.toString('base64') };
}

test('panelAtOnActiveSheet resolves Language panel by recorded index across all 7 localized captions', () => {
  const enDump = parseDump(makeSettingsDump({ activeTab: 'General' }));
  const enPanels = panelsOf(enDump, 181);
  const languageIndex = enPanels.findIndex((p) => p.text.startsWith('Language'));
  assert.equal(languageIndex, 6);
  assert.equal(enPanels.length, 9);

  const locales = [
    ['Allgemein', 'Sprache (Neustart erforderlich)'],
    ['General', 'Idioma (requiere reiniciar)'],
    ['Général', 'Langue (redémarrage requis)'],
    ['General', '言語 (再起動が必要)'],
    ['일반', '언어 (다시 시작 필요)'],
    ['Chung', 'Ngôn ngữ (cần khởi động lại)'],
    ['常规', '语言 (需要重启)'],
  ];

  for (const [generalCaption, languageCaption] of locales) {
    const t = parseDump(makeSettingsDump({ activeTab: 'General', generalCaption, languageCaption }));
    const found = panelAtOnActiveSheet(t, languageIndex, {
      sheetLid: 181,
      expectedCount: enPanels.length,
      expectedSize: { w: 608, h: 149 },
    });
    assert.ok(found, `expected localized Language panel for ${generalCaption}/${languageCaption}`);
    assert.equal(found.sheet.lid, 181);
    assert.equal(found.panel.lid, 188);
    assert.equal(found.panel.text, languageCaption);
    assert.deepEqual(found.panel.rect, { x: 129, y: 473, w: 608, h: 149 });
  }
});

test('panelAtOnActiveSheet fails closed on invalid index, missing/ambiguous sheet, panel-count mismatch, or zero-area rect', () => {
  const general = parseDump(
    makeSettingsDump({ activeTab: 'General', generalCaption: 'Allgemein', languageCaption: 'Sprache' }),
  );
  assert.equal(panelAtOnActiveSheet(general, -1), null);
  assert.equal(panelAtOnActiveSheet(general, 1.5), null);
  assert.equal(panelAtOnActiveSheet(general, 99), null);
  assert.equal(panelAtOnActiveSheet(general, 6, { sheetLid: 24, expectedCount: 9 }), null);
  assert.equal(panelAtOnActiveSheet(general, 6, { sheetLid: 181, expectedCount: 8 }), null);

  const noSettings = parseDump(makeSettingsDump({ settingsOpen: false }));
  assert.equal(panelAtOnActiveSheet(noSettings, 6, { expectedCount: 9 }), null);

  const twoVisible = parseDump(makeSettingsDump({ activeTab: 'General', extraVisibleSheet: true }));
  assert.equal(panelAtOnActiveSheet(twoVisible, 6, { expectedCount: 9 }), null);

  const onMidi = parseDump(makeSettingsDump({ activeTab: 'MIDI' }));
  assert.equal(panelAtOnActiveSheet(onMidi, 0, { expectedCount: 9 }), null);
  assert.equal(panelAtOnActiveSheet(onMidi, 6), null);

  const zeroPanel = GENERAL_PANELS_EN.map((p) => (p.lid === 188 ? { ...p, w: 0, h: 0 } : p));
  const collapsed = parseDump(makeSettingsDump({ activeTab: 'General', generalPanels: zeroPanel }));
  assert.equal(panelAtOnActiveSheet(collapsed, 6, { sheetLid: 181, expectedCount: 9 }), null);

  // Dimension check rejects a misidentified panel whose w/h does not match the recorded Language panel (608x149)
  assert.equal(
    panelAtOnActiveSheet(general, 6, { sheetLid: 181, expectedCount: 9, expectedSize: { w: 608, h: 171 } }),
    null,
  );
  assert.equal(
    panelAtOnActiveSheet(general, 6, { sheetLid: 181, expectedCount: 9, expectedSize: { w: 500, h: 149 } }),
    null,
  );
  assert.ok(
    panelAtOnActiveSheet(general, 6, { sheetLid: 181, expectedCount: 9, expectedSize: { w: 610, h: 147 } }),
    'expected small <= 4 px rounding delta to be accepted',
  );
});

test('goTab waits for localized General sheet by panel count, handles delayed/shifted tabs, and preserves strict English default', async () => {
  // 1. Delayed switch from MIDI (3 panels) to localized Allgemein (9 panels): must not return MIDI on poll 0
  let activeTab = 'MIDI';
  let pollsAfterClick = 0;
  const delayedGuest = {
    dumpRetries: 0,
    async click(x) {
      const selX = SETTINGS_WIN.x + SELECTOR.x;
      const targetX = selX + TAB_CLICK.General * SELECTOR.w;
      if (Math.abs(x - targetX) < 4) pollsAfterClick = 1;
    },
    async ev(expr) {
      if (!expr.includes('deskDumpBase64(false)')) throw new Error(`unexpected ev: ${expr}`);
      if (pollsAfterClick > 0 && pollsAfterClick++ >= 2) activeTab = 'General';
      return makeSettingsDump({ activeTab, generalCaption: 'Allgemein', languageCaption: 'Sprache' });
    },
  };
  assert.equal(await goTab(delayedGuest, 'General', { anyCaption: true, panelCount: 9, ms: 2000 }), 181);
  // Strict English default still rejects localized Allgemein caption
  assert.equal(await goTab(delayedGuest, 'General', { ms: 40 }), null);

  // 2. Shifted localized tab (e.g. Vietnamese "Âm thanh" pushes "Chung" rightward to slot 2): TAB_CLICK.General hits Audio, slot scan finds General
  let shiftedTab = 'MIDI';
  const shiftedClicks = [];
  const shiftedGuest = {
    dumpRetries: 0,
    async click(x) {
      const rx = x - (SETTINGS_WIN.x + SELECTOR.x);
      shiftedClicks.push(rx);
      if (rx >= 145 && rx <= 210) shiftedTab = 'General';
      else if (rx >= 50 && rx < 145) shiftedTab = 'Audio';
      else shiftedTab = 'MIDI';
    },
    async ev(expr) {
      if (!expr.includes('deskDumpBase64(false)')) throw new Error(`unexpected ev: ${expr}`);
      return makeSettingsDump({ activeTab: shiftedTab, generalCaption: 'Chung', languageCaption: 'Ngôn ngữ' });
    },
  };
  assert.equal(await goTab(shiftedGuest, 'General', { anyCaption: true, panelCount: 9, ms: 40 }), 181);
  assert.ok(shiftedClicks.length >= 2, 'expected fallback slot scan after shifted TAB_CLICK.General missed');

  // 3. Unknown tab name and unmatched panel count fail closed
  assert.equal(await goTab(shiftedGuest, 'NoSuchTab', { anyCaption: true, panelCount: 9, ms: 30 }), null);
  assert.equal(await goTab(shiftedGuest, 'General', { anyCaption: true, panelCount: 99, ms: 30 }), null);
});

function createLanguageMockCtx({
  generalCaptionAfter = 'Allgemein',
  languageCaptionAfter = 'Sprache (Neustart erforderlich)',
  postReloadMode = 'localized-changed',
  shiftedTabAfter = false,
} = {}) {
  const basePic = makePic(900, 1000, [28, 30, 34, 255]);
  const langRect = { x: 129, y: 473, w: 608, h: 149 };
  const enPic = paintRect(basePic, langRect, [50, 70, 90, 255]);
  const pickedPic = paintRect(basePic, langRect, [90, 130, 170, 255]);
  const localizedPic = paintRect(basePic, langRect, [150, 110, 60, 255]);

  let reloaded = false;
  let settingsOpen = false;
  let activeTab = 'MIDI';
  let popupOpen = false;
  let picked = false;
  let postReloadStateReads = 0;

  const popup = { lid: 300, x: 180, y: 500, w: 220, h: 160 };

  const currentPanels = () => {
    if (!reloaded) return GENERAL_PANELS_EN;
    if (postReloadMode === 'missing-panel') return GENERAL_PANELS_EN.filter((p) => p.lid !== 188);
    if (postReloadMode === 'wrong-panel-size') {
      return GENERAL_PANELS_EN.map((p) => (p.lid === 188 ? { ...p, w: 608, h: 171 } : p));
    }
    if (postReloadMode === 'offscreen-panel') {
      return GENERAL_PANELS_EN.map((p) => (p.lid === 188 ? { ...p, x: 2000, y: 2000 } : p));
    }
    return GENERAL_PANELS_EN;
  };

  const dumpWindows = () =>
    makeSettingsDump({
      settingsOpen,
      activeTab,
      generalCaption: reloaded ? generalCaptionAfter : 'General',
      languageCaption: reloaded ? languageCaptionAfter : 'Language (requires a restart to take effect)',
      generalPanels: currentPanels(),
      popup: popupOpen ? popup : null,
    });

  const renderPic = () => {
    if (!reloaded) return picked ? pickedPic : enPic;
    if (postReloadMode === 'identical-pixels') return enPic;
    return localizedPic;
  };

  const guest = {
    dumpRetries: 0,
    async focusDesktop() {},
    async state() {
      if (reloaded) {
        postReloadStateReads++;
        const title = postReloadStateReads <= 1 ? 'FL Studio (boot)' : 'FL Studio - default.flp';
        return { state: 'engine-idle', title };
      }
      return { state: 'engine-idle', title: 'FL Studio - default.flp' };
    },
    async findWindow() {
      return null;
    },
    async key(code) {
      if (code === 'F10') {
        if (reloaded && postReloadMode === 'reopen-fails') {
          settingsOpen = false;
          return;
        }
        settingsOpen = true;
        activeTab = 'MIDI';
      }
      if (code === 'Escape') {
        if (popupOpen) popupOpen = false;
        else settingsOpen = false;
      }
    },
    async escape() {
      if (popupOpen) popupOpen = false;
      else settingsOpen = false;
    },
    async click(x, y) {
      const selX = SETTINGS_WIN.x + SELECTOR.x;
      const selY = SETTINGS_WIN.y + SELECTOR.y;
      if (settingsOpen && y >= selY && y <= selY + SELECTOR.h) {
        const rx = x - selX;
        if (reloaded && shiftedTabAfter) {
          if (rx >= 145 && rx <= 210) activeTab = 'General';
          else if (rx >= 50 && rx < 145) activeTab = 'Audio';
          else activeTab = 'MIDI';
        } else if (rx >= 108 && rx <= 190) {
          activeTab = 'General';
        } else {
          activeTab = 'MIDI';
        }
        return;
      }
      if (popupOpen && x >= popup.x && x <= popup.x + popup.w && y >= popup.y && y <= popup.y + popup.h) {
        popupOpen = false;
        picked = true;
        return;
      }
      if (
        settingsOpen &&
        activeTab === 'General' &&
        x >= langRect.x &&
        x <= langRect.x + langRect.w &&
        y >= langRect.y &&
        y <= langRect.y + langRect.h
      ) {
        popupOpen = true;
      }
    },
    async windows() {
      const wins = [{ lid: 1, x: 0, y: 0, w: 900, h: 1000, cls: 'TFruityLoopsMainForm', title: 'FL Studio' }];
      if (settingsOpen) wins.push({ ...SETTINGS_WIN, cls: 'TMIDIForm', title: `Settings - ${activeTab}` });
      if (popupOpen) wins.push({ ...popup, cls: POPUP, title: '' });
      return wins;
    },
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) return dumpWindows();
      if (expr.includes('deskDumpBase64(true)')) return picToDump(renderPic());
      throw new Error(`unexpected ev: ${expr}`);
    },
  };

  const page = {
    async reload() {
      reloaded = true;
      settingsOpen = false;
      popupOpen = false;
      activeTab = 'MIDI';
      postReloadStateReads = 0;
    },
  };

  return { guest, page };
}

describe('languageRun post-reload localized lookup', { concurrency: true }, () => {
  test('passes when post-reload tab and Language panel captions are localized and pixels differ from English', async () => {
    const ctx = createLanguageMockCtx({
      generalCaptionAfter: 'Allgemein',
      languageCaptionAfter: 'Sprache (Neustart erforderlich)',
      postReloadMode: 'localized-changed',
    });
    const res = await languageRun(ctx, 1);
    assert.equal(res.ok, true);
    assert.equal(res.engineState, 'engine-idle');
    assert.equal(res.results.changed, true);
    assert.equal(res.results.afterReloadDiffers, true);
    assert.equal(res.results.panelIndex, 6);
    assert.equal(res.results.panelFoundAfterReload, true);
  });

  test('passes when localized tab widths shift General away from English TAB_CLICK.General', async () => {
    const ctx = createLanguageMockCtx({
      generalCaptionAfter: 'Chung',
      languageCaptionAfter: 'Ngôn ngữ (cần khởi động lại)',
      postReloadMode: 'localized-changed',
      shiftedTabAfter: true,
    });
    const res = await languageRun(ctx, 6);
    assert.equal(res.ok, true);
    assert.equal(res.results.afterReloadDiffers, true);
    assert.equal(res.results.panelFoundAfterReload, true);
  });

  test('fails closed when post-reload localized panel pixels are identical to English', async () => {
    const ctx = createLanguageMockCtx({
      generalCaptionAfter: 'Général',
      languageCaptionAfter: 'Langue (redémarrage requis)',
      postReloadMode: 'identical-pixels',
    });
    const res = await languageRun(ctx, 3);
    assert.equal(res.ok, false);
    assert.equal(res.results.changed, true);
    assert.equal(res.results.afterReloadDiffers, false);
    assert.equal(res.results.panelFoundAfterReload, true);
  });

  test('fails closed when post-reload panel is missing, wrong-sized, Settings fails to reopen, or panel is clipped off-screen', async () => {
    const [missingPanel, wrongSize, reopenFail, offscreenFail] = await Promise.all([
      languageRun(createLanguageMockCtx({ postReloadMode: 'missing-panel' }), 1),
      languageRun(createLanguageMockCtx({ postReloadMode: 'wrong-panel-size' }), 1),
      languageRun(createLanguageMockCtx({ postReloadMode: 'reopen-fails' }), 1),
      languageRun(createLanguageMockCtx({ postReloadMode: 'offscreen-panel' }), 1),
    ]);
    assert.equal(missingPanel.ok, false);
    assert.equal(missingPanel.results.afterReloadDiffers, false);
    assert.equal(missingPanel.results.panelFoundAfterReload, false);

    assert.equal(wrongSize.ok, false);
    assert.equal(wrongSize.results.afterReloadDiffers, false);
    assert.equal(wrongSize.results.panelFoundAfterReload, false);

    assert.equal(reopenFail.ok, false);
    assert.equal(reopenFail.results.afterReloadDiffers, false);
    assert.equal(reopenFail.results.panelFoundAfterReload, false);

    assert.equal(offscreenFail.ok, false);
    assert.equal(offscreenFail.results.afterReloadDiffers, false);
    assert.equal(offscreenFail.results.panelFoundAfterReload, true);
  });
});
