// windows/browser-list-diagnose (Issue #2452): a diagnosis of the Browser's list (the Sounds screen), which is not drawn. The scenario runs on a fresh page (atStartup), so its
// listeners are set before the project opens, when the list's face loads. Its steps are those of browser-face-tabs: the Welcome is closed, the default project opens,
// the Browser is shown, and the page waits 10 s. Five probes are reported in notes and results (none of them decides ok):
//   1. the face (iframe[data-ss-webview2]): its count, src, rectangle (CSS px) and load events;
//   2. the face's document: element counts and Preview candidates, or that it is not reachable;
//   3. the /_wv2/ responses by status, details of errors and sampled HTML responses, and failedRequests;
//   4. the engine log's webview2: lines (the first 20);
//   5. the black share of the Browser window's rectangle in a screenshot (CSS px mapped to screenshot px).
// ok is decided by engine-idle at the start and end. A value that cannot be read is written as such.
import { windowTable } from '../../lib/common.mjs';
import { absoluteRect, childrenOfClass } from '../../lib/dump.mjs';
import { closeWelcome, dismissProblems, noThanks, sleep, waitProjectOpen, waitStable } from '../../lib/flow.mjs';
import { decodePngRgba } from '../../lib/perceptual.mjs';
import { defineScenario } from '../../lib/scenario.mjs';
import { BROWSER } from '../../lib/windows.mjs';

const FACE_ATTR = 'data-ss-webview2';
const WV2_PATH = '/_wv2/';
const SETTLE_MS = 10000;
const HTML_RESPONSE_LIMIT = 20;
const RESPONSE_READ_WAIT_MS = 5000;
const WV2_LOG_LINES = 20;
const LOG_CHARS = 300;
const WEBVIEW2_LOG = /^(?:\[err\] )?webview2: /;
const UNREAD = '確認できない';
const UNMEASURED = '未測定';

const cut = (v, n = 200) => String(v ?? '').slice(0, n);
const parseUrl = (url) => {
  try {
    return new URL(url);
  } catch {
    return null;
  }
};
const hostPath = (url) => url ? `${url.host}${url.pathname}` : UNREAD;

/** counts the face's load events: the window's total and each face's own (the capture listener of the document) */
const FACE_LOADS = (attr) => {
  window.__e2eFaceLoads = 0;
  document.addEventListener('load', (e) => {
    const t = e.target;
    if (t && t.hasAttribute && t.hasAttribute(attr)) {
      t.__e2eLoads = (t.__e2eLoads ?? 0) + 1;
      window.__e2eFaceLoads++;
    }
  }, true);
  return true;
};

const FACE_INFO = (attr) => Array.from(document.querySelectorAll(`iframe[${attr}]`)).map((f) => {
  const r = f.getBoundingClientRect();
  return {
    id: f.getAttribute('data-ss-webview2-id'),
    src: f.getAttribute('src')?.split(/[?#]/, 1)[0] ?? null,
    srcdocChars: f.hasAttribute('srcdoc') ? (f.getAttribute('srcdoc') ?? '').length : null,
    rect: { left: r.left, top: r.top, width: r.width, height: r.height },
    loads: f.__e2eLoads ?? 0,
  };
});

const FACE_DOCS = (attr) => Array.from(document.querySelectorAll(`iframe[${attr}]`)).map((f) => {
  try {
    const d = f.contentDocument;
    if (!d) return { reachable: false, reason: 'contentDocument は null' };
    const previewCandidates = [];
    let previewCount = 0;
    for (const el of d.querySelectorAll('button, a, [aria-label], [title]')) {
      const text = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')]
        .find((value) => /preview|プレビュー/i.test(value ?? ''));
      if (text === undefined) continue;
      previewCount++;
      if (previewCandidates.length < 5) previewCandidates.push({
        tag: el.localName.slice(0, 80),
        class: (el.getAttribute('class') ?? '').slice(0, 80),
        text: text.trim().slice(0, 80),
      });
    }
    return {
      reachable: true,
      location: String(d.location?.href ?? '').split(/[?#]/, 1)[0].slice(0, 160),
      bodyChars: d.body ? d.body.textContent.length : 0,
      a: d.querySelectorAll('a').length,
      img: d.querySelectorAll('img').length,
      previewCount,
      previewCandidates,
      listItemCount: d.querySelectorAll('li, tr, [role=row], [role=option]').length,
    };
  } catch (e) {
    return { reachable: false, reason: `${e?.name ?? 'Error'}: ${String(e?.message ?? e).slice(0, 160)}` };
  }
});

/** the page's /_wv2/ responses by status (and the ones of a child frame: the faces'), its responses of 4xx or 5xx, and its failed requests; the listeners stay until stop() */
function watchTraffic(page) {
  const t = { wv2ByStatus: {}, wv2FromFrame: 0, wv2Urls: [], responses4xx5xx: 0, requestFailed: 0, wv2Failed: 0, failures: [] };
  const details = [];
  const pending = [];
  let htmlResponses = 0;
  const onResponse = (r) => {
    const status = r.status();
    const isError = status >= 400 && status < 600;
    if (isError) t.responses4xx5xx++;
    const url = parseUrl(r.url());
    if (!url?.pathname.startsWith(WV2_PATH)) return;
    t.wv2ByStatus[status] = (t.wv2ByStatus[status] ?? 0) + 1;
    let fromFrame = false;
    try {
      fromFrame = r.frame() !== page.mainFrame();
    } catch {
      fromFrame = false;
    }
    if (fromFrame) t.wv2FromFrame++;
    if (t.wv2Urls.length < 5) t.wv2Urls.push(`${status} ${cut(hostPath(url), 160)}`);
    const contentType = r.headers()['content-type'] ?? null;
    const isHtml = contentType?.split(';', 1)[0].trim().toLowerCase() === 'text/html';
    if (isHtml) htmlResponses++;
    if (!isError && !(isHtml && htmlResponses <= HTML_RESPONSE_LIMIT)) return;

    const detail = { host: url.host, path: url.pathname, status, contentType, bodyPrefix: null, hasCookie: null };
    details.push(detail);
    // Start reading immediately; Playwright may lose access to the body after a navigation.
    pending.push(r.text().then((text) => { detail.bodyPrefix = cut(text); }).catch(() => {}));
    pending.push(r.request().headerValue('cookie').then((value) => { detail.hasCookie = value !== null; }).catch(() => {}));
  };
  const onFailed = (r) => {
    t.requestFailed++;
    const url = parseUrl(r.url());
    if (url?.pathname.startsWith(WV2_PATH)) t.wv2Failed++;
    if (t.failures.length < 5) t.failures.push(`${r.failure()?.errorText ?? 'failed'} ${cut(hostPath(url), 160)}`);
  };
  page.on('response', onResponse);
  page.on('requestfailed', onFailed);
  const stop = () => { page.off('response', onResponse); page.off('requestfailed', onFailed); };
  async function responseDetails() {
    stop();
    let timer;
    // An unfinished download must not turn this diagnostic into a failure or stall the scenario.
    try {
      await Promise.race([
        Promise.all(pending),
        new Promise((resolve) => { timer = setTimeout(resolve, RESPONSE_READ_WAIT_MS); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    return details.map((detail) => ({ ...detail }));
  }
  return { t, stop, responseDetails };
}

/** the black share of the Browser window's rectangle: pixels whose R, G and B are 0, in a screenshot of the page (the face is in it). A value that cannot be measured says why */
async function browserBlackShare(guest, page) {
  try {
    const t = await windowTable(guest);
    const b = childrenOfClass(t, [BROWSER]).find((c) => c.vis);
    if (!b) return { measured: false, reason: 'Browser 窓（TSampleListForm）が表示されていない' };
    const r = absoluteRect(t, b.lid);
    if (!r) return { measured: false, reason: 'Browser 窓の矩形が window table に無い' };
    const d = await guest.desk();
    const k = d.w / d.gw;
    const shot = await guest.send('Page.captureScreenshot', { format: 'png' });
    const pic = decodePngRgba(Buffer.from(shot.data, 'base64'));
    const cssWidth = await page.evaluate(() => window.innerWidth);
    const s = pic.width / cssWidth;
    const x0 = Math.max(0, Math.floor((d.x + r.x * k) * s));
    const x1 = Math.min(pic.width, Math.ceil((d.x + (r.x + r.w) * k) * s));
    const y0 = Math.max(0, Math.floor((d.y + r.y * k) * s));
    const y1 = Math.min(pic.height, Math.ceil((d.y + (r.y + r.h) * k) * s));
    let black = 0, total = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * pic.width + x) * 4;
        total++;
        if (pic.rgba[i] === 0 && pic.rgba[i + 1] === 0 && pic.rgba[i + 2] === 0) black++;
      }
    }
    if (total === 0) return { measured: false, reason: 'the rectangle is outside the screenshot' };
    return { measured: true, rectGuestPx: { x: r.x, y: r.y, w: r.w, h: r.h }, blackPixels: black, totalPixels: total, share: Math.round((black / total) * 10000) / 10000 };
  } catch (e) {
    return { measured: false, reason: cut(e?.message ?? e, 200) };
  }
}

export default defineScenario({
  id: 'windows/browser-list-diagnose',
  displays: ['4k-dpr1'],
  atStartup: true,
  needsMs: 340000,
  async run({ guest, page, log }) {
    const notes = [];
    const traffic = watchTraffic(page);
    try {
      const first = await waitStable(guest, 180000);
      notes.push(`起動: engine-idle に達した ${first.state === 'engine-idle'}（state ${first.state}、${first.waitedMs} ms）`);
      if (first.state !== 'engine-idle') return { ok: false, engineState: first.state, notes };
      await page.evaluate(FACE_LOADS, FACE_ATTR);
      await noThanks(guest);
      await closeWelcome(guest);
      const open = await waitProjectOpen(guest, first.title, 120000);
      notes.push(`既定のプロジェクト: opened ${open.opened}（${open.waitedMs} ms）、state ${open.state}`);
      await dismissProblems(guest);
      const shown = childrenOfClass(await windowTable(guest), [BROWSER]).some((c) => c.vis);
      notes.push(`Browser 窓（TSampleListForm）の表示: ${shown}`);
      await sleep(SETTLE_MS);

      const faces = await page.evaluate(FACE_INFO, FACE_ATTR);
      const loadsTotal = await page.evaluate(() => window.__e2eFaceLoads ?? null);
      notes.push(`1. 面（iframe[${FACE_ATTR}]）の数: ${faces.length}、load イベントの総数: ${loadsTotal ?? UNREAD}`);
      for (const f of faces) {
        notes.push(`   面 #${f.id}: src ${f.src ?? '（なし）'}${f.srcdocChars !== null ? `、srcdoc ${f.srcdocChars} 文字` : ''}、矩形 left ${f.rect.left} top ${f.rect.top} width ${f.rect.width} height ${f.rect.height}（CSS px）、load ${f.loads} 回`);
      }

      const docs = await page.evaluate(FACE_DOCS, FACE_ATTR);
      notes.push(`2. 面の文書: ${docs.length} 件`);
      for (const [i, d] of docs.entries()) {
        notes.push(d.reachable
          ? `   面 ${i + 1}: 同一オリジンで届く（${d.location}）、body の文字数 ${d.bodyChars}、a ${d.a}、img ${d.img}、Preview の操作候補 ${d.previewCount} 件、一覧の項目候補 ${d.listItemCount} 件`
          : `   面 ${i + 1}: 届かない（${d.reason}）`);
        for (const candidate of d.previewCandidates ?? []) notes.push(`      ${JSON.stringify(candidate)}`);
      }

      const { t } = traffic;
      const responseDetails = await traffic.responseDetails();
      const failed = t.requestFailed + t.responses4xx5xx;
      notes.push(`3. /_wv2/ 応答（ステータス別）: ${JSON.stringify(t.wv2ByStatus)}、子フレームからの応答 ${t.wv2FromFrame} 件`);
      notes.push(`   failedRequests ${failed}（requestfailed ${t.requestFailed}、4xx・5xx の応答 ${t.responses4xx5xx}、/_wv2/ の失敗 ${t.wv2Failed}）`);
      notes.push(`   応答の詳細: ${responseDetails.length} 件`);
      for (const detail of responseDetails) notes.push(`      ${JSON.stringify(detail)}`);

      let logLines = null;
      try {
        logLines = await guest.ev('window.__app.engineLog()');
      } catch {
        logLines = null;
      }
      const wv2Lines = Array.isArray(logLines) ? logLines.filter((l) => WEBVIEW2_LOG.test(l)) : null;
      const first20 = wv2Lines ? wv2Lines.slice(0, WV2_LOG_LINES).map((l) => cut(l, LOG_CHARS)) : null;
      notes.push(first20
        ? `4. エンジンログの webview2: 行 ${wv2Lines.length} 件（先頭 ${first20.length} 件）`
        : `4. エンジンログの webview2: 行 ${UNREAD}`);
      for (const [i, l] of (first20 ?? []).entries()) notes.push(`   ${i + 1}: ${l}`);

      const black = await browserBlackShare(guest, page);
      notes.push(black.measured
        ? `5. Browser 窓の矩形（guest px ${black.rectGuestPx.x},${black.rectGuestPx.y} ${black.rectGuestPx.w}x${black.rectGuestPx.h}）の黒画素の割合: ${black.share}（黒 ${black.blackPixels} / 全 ${black.totalPixels} 画素）`
        : `5. Browser 窓の矩形の黒画素の割合: ${UNMEASURED}（${black.reason}）`);

      const end = (await guest.state().catch(() => null)) ?? { state: 'unreadable' };
      log(`faces ${faces.length}, face docs ${docs.length}, /_wv2/ ${JSON.stringify(t.wv2ByStatus)}, failedRequests ${failed}, webview2 lines ${wv2Lines?.length ?? UNREAD}, engine ${end.state}`);
      const results = {
        faces: { count: faces.length, items: faces, loadEventsTotal: loadsTotal },
        faceDocuments: docs,
        wv2: { byStatus: t.wv2ByStatus, fromChildFrame: t.wv2FromFrame, urls: t.wv2Urls, responseDetails },
        failedRequests: { total: failed, requestFailed: t.requestFailed, responses4xx5xx: t.responses4xx5xx, wv2Failed: t.wv2Failed, failures: t.failures },
        engineLog: { webview2Lines: wv2Lines ? wv2Lines.length : null, first20 },
        browserBlackShare: black,
      };
      return { ok: first.state === 'engine-idle' && end.state === 'engine-idle', engineState: end.state, notes, results };
    } finally {
      traffic.stop();
    }
  },
});
