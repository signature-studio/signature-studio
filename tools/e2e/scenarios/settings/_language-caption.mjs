// Text observed in the guest's MIDI settings title and File menu after restarting in each locale.
import * as S from '../../lib/settings.mjs';
import { guestText, windowTable, openLids, closeNew, newWindows, openMenu } from '../../lib/common.mjs';

const TEXT = {
  de: ['Einstellungen - MIDI-Ein- / Ausgangsgeräte', 'Speichern als neue Version'],
  es: ['Ajustes - Dispositivos de Entrada / Salida MIDI', 'Guardar nueva versión'],
  fr: ["Réglages - Interfaces d'entrée / sortie MIDI", 'Sauvegarder nouvelle version'],
  ja: ['設定 - MIDI 入力 / 出力デバイス', '新しいバージョンで保存'],
  ko: ['설정 - MIDI 입력 / 출력 장치', '새 버전으로 저장'],
  vi: ['Cài đặt - Thiết bị đầu vào / đầu ra MIDI', 'Lưu phiên bản mới'],
  zh: ['设置 - MIDI 输入/输出设备', '保存新版本'],
};

// ss_win's diagnostic window table projects non-ASCII UTF-16 units to '?'. Check
// both the live window's projected title and the full, undiscarded text in guest memory.
const tableTitle = (title) => title.replace(/[^\x20-\x7e]|["\\]/g, '?');
async function hasText(g, marker) {
  const { best } = await guestText(g, [marker]);
  // guestText also searches the low bytes of the marker. That match is only
  // meaningful for ASCII; localized non-ASCII characters must match in UTF-16.
  return best?.enc === 'utf16le' || (best?.enc === 'ascii' && /^[\x20-\x7e]+$/.test(marker));
}

export async function captionAfterChoice(ctx, r, code) {
  if (!r.ok) return r;
  const g = ctx.guest;
  const [expectedTitle, menuLabel] = TEXT[code];
  const base = await openLids(g);
  await g.focusDesktop();
  await g.key('F10', 'F10', 121);
  let title = null;
  let titleMatches = false;
  try {
    const w = await S.settingsOpened(g);
    if (w) {
      const table = await windowTable(g);
      title = table.top.find((win) => win.lid === w.lid)?.title ?? null;
      const sheets = S.visibleSheets(table, w.lid);
      titleMatches = sheets.length === 1 && sheets[0].text === 'MIDI' &&
        title === tableTitle(expectedTitle) && await hasText(g, expectedTitle);
    }
  } finally {
    await closeNew(g, base);
  }
  let menuMatches = false;
  try {
    await openMenu(g, 'File');
    const { pops } = await newWindows(g, base);
    menuMatches = pops.length === 1 && pops[0].w > 0 && pops[0].h > 0 && await hasText(g, menuLabel);
  } finally {
    await closeNew(g, base);
  }
  const state = await S.engineState(g);
  return {
    ...r,
    ok: titleMatches && menuMatches && state === 'engine-idle',
    engineState: state,
    notes: [...r.notes, `${code} after reload: MIDI title ${JSON.stringify(expectedTitle)} matched ${titleMatches}; File menu item ${JSON.stringify(menuLabel)} matched ${menuMatches}`],
    results: { ...r.results, code, title, titleMatches, menuLabel, menuMatches },
  };
}
