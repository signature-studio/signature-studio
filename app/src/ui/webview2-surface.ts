// Issue #1362 / Multi-WebView2 isolation: hosts one isolated iframe per active WebView2 controller id over the desktop canvas.
// Each controller has its own wrapper, iframe, bounds, origin, visibility, front-occlusion clip-path, blob URL pool, and navigation sequence:
// closing one controller (e.g. Buy FL Studio) tears down ONLY its own iframe without disturbing any sibling controller (e.g. Browser Sounds/Presets).
// Bundled local file: pages are loaded from lazy assets with CSSOM stylesheets (CSP-compliant, script-src 'none').
// Non-embeddable external http(s):// URLs (blocked under COEP / X-Frame-Options) render a styled dark card with an "Open in browser" button wired from the parent window.
import { isSafeExternalUrl } from '../engine/open-url.ts';
import type { FromWorker } from '../engine/protocol.ts';
import { suppressContextMenu } from '../input/context-menu.ts';

/** the mark this Issue puts on each face's iframe (tools/browser-panel/measure.mjs counts the iframes that carry it) */
export const FACE_ATTR = 'data-fl-webview2';
/** per-controller id attribute placed on each face's iframe */
export const FACE_ID_ATTR = 'data-fl-webview2-id';
/** what the face shows where its document has no background: the desktop's colour (fle_desk.h FLE_DESK_BACKGROUND) */
export const FACE_BACKGROUND = '#05070a';

export interface FaceBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
export interface FaceRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** the face's rectangle in CSS pixels: the controller's bounds (guest pixels, from its window's client origin on the guest's screen) at `scale` CSS pixels per guest pixel */
export function faceRect(b: FaceBounds, origin: { x: number; y: number } | null, scale: number): FaceRect {
  const ox = origin?.x ?? 0,
    oy = origin?.y ?? 0;
  return {
    left: (ox + b.left) * scale,
    top: (oy + b.top) * scale,
    width: (b.right - b.left) * scale,
    height: (b.bottom - b.top) * scale,
  };
}

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** the parts of `b` that no box of `over` covers: disjoint boxes, none of them empty (Issue #1376: the face minus the windows painted over it) */
export function subtractBoxes(b: Box, over: Box[]): Box[] {
  let parts: Box[] = [b];
  for (const o of over) {
    const next: Box[] = [];
    for (const p of parts) {
      if (o.left >= p.right || o.right <= p.left || o.top >= p.bottom || o.bottom <= p.top) {
        next.push(p);
        continue;
      }
      const top = Math.max(o.top, p.top),
        bottom = Math.min(o.bottom, p.bottom);
      if (o.top > p.top) next.push({ left: p.left, top: p.top, right: p.right, bottom: o.top });
      if (o.bottom < p.bottom) next.push({ left: p.left, top: o.bottom, right: p.right, bottom: p.bottom });
      if (o.left > p.left) next.push({ left: p.left, top: top, right: o.left, bottom: bottom });
      if (o.right < p.right) next.push({ left: o.right, top: top, right: p.right, bottom: bottom });
    }
    parts = next;
  }
  return parts.filter((p) => p.right > p.left && p.bottom > p.top);
}

/** Valid CSS clip-path value that hides a 100%-occluded iframe (Chrome rejects empty path(evenodd, "") and falls back to none). */
export const FULLY_OCCLUDED_CLIP = 'inset(100%)';

/** the clip-path of the face (`b`, in the face's own CSS pixels) for the windows `over` painted over it: the parts of the face that they do not cover, as path(evenodd, ...); '' when no window meets the face; inset(100%) when fully covered */
export function faceClipPath(b: Box, over: Box[]): string {
  const hit = over.filter((o) => o.left < b.right && o.right > b.left && o.top < b.bottom && o.bottom > b.top);
  if (hit.length === 0) return '';
  const r = (v: number): number => Math.round(v * 1000) / 1000;
  const parts = subtractBoxes(b, hit);
  if (parts.length === 0) return FULLY_OCCLUDED_CLIP;
  return `path(evenodd, "${parts.map((p) => `M${r(p.left)} ${r(p.top)}H${r(p.right)}V${r(p.bottom)}H${r(p.left)}Z`).join(' ')}")`;
}

/** the document without its <style> blocks, and the blocks' CSS (the page sets them up as style sheets: installing them as elements would be refused by the CSP); character-tokenized without HTML regexes */
export function splitStyles(html: string): { markup: string; styles: string[] } {
  const styles: string[] = [];
  const n = html.length;
  let markup = '';
  let i = 0;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      markup += html.slice(i);
      break;
    }
    markup += html.slice(i, lt);
    let end = lt + 1;
    let quote = '';
    while (end < n) {
      const ch = html[end]!;
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        end++;
        break;
      }
      end++;
    }
    const tag = html.slice(lt, end);
    let p = 1;
    const isClose = tag[p] === '/';
    if (isClose) p++;
    while (p < tag.length && isWs(tag[p]!)) p++;
    const nameStart = p;
    while (p < tag.length && isTagNameChar(tag[p]!)) p++;
    const tagName = tag.slice(nameStart, p).toLowerCase();
    if (tagName === 'style' && !isClose && !tag.endsWith('/>')) {
      let cur = end;
      let closeStart = -1;
      let closeEnd = -1;
      while (cur < n) {
        const nextLt = html.indexOf('</', cur);
        if (nextLt < 0) break;
        let q = nextLt + 2;
        while (q < n && isWs(html[q]!)) q++;
        const ns = q;
        while (q < n && isTagNameChar(html[q]!)) q++;
        if (html.slice(ns, q).toLowerCase() === 'style') {
          while (q < n && isWs(html[q]!)) q++;
          if (q < n && html[q] === '>') {
            closeStart = nextLt;
            closeEnd = q + 1;
            break;
          }
        }
        cur = nextLt + 2;
      }
      if (closeStart >= 0) {
        styles.push(html.slice(end, closeStart));
        i = closeEnd;
      } else {
        styles.push(html.slice(end));
        i = n;
      }
    } else if (tagName === 'style' && isClose) {
      i = end;
    } else {
      markup += tag;
      i = end;
    }
  }
  return { markup, styles };
}

function withStrictDocCsp(markup: string): string {
  const meta =
    "<meta http-equiv=\"Content-Security-Policy\" content=\"script-src 'none'; object-src 'none'; base-uri 'none';\">";
  if (/<head\b[^>]*>/i.test(markup)) return markup.replace(/<head\b[^>]*>/i, (m) => `${m}${meta}`);
  return `${meta}${markup}`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) =>
    ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '"' ? '&quot;' : '&#39;',
  );
}

const EXTERNAL_CARD_CSS = `
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: #181c22;
    color: #dce1e8;
    font-family: system-ui, -apple-system, sans-serif;
    display: flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
  }
  .card {
    max-width: min(360px, calc(100% - 28px));
    padding: 18px 20px;
    background: #222730;
    border: 1px solid #384150;
    border-radius: 6px;
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45);
    text-align: center;
  }
  .badge {
    display: inline-block;
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: #f09547;
    background: rgba(217, 119, 36, 0.16);
    border: 1px solid rgba(240, 149, 71, 0.35);
    border-radius: 999px;
    padding: 3px 10px;
    margin: 0 0 10px;
  }
  .host {
    font-size: 14px;
    font-weight: 600;
    color: #f0f4fa;
    margin: 0 0 8px;
    word-break: break-word;
  }
  .desc {
    font-size: 12px;
    line-height: 1.5;
    color: #aab4c4;
    margin: 0 0 10px;
  }
  .url {
    font-size: 11px;
    color: #7d899b;
    background: #14181e;
    border: 1px solid #2c3340;
    border-radius: 4px;
    padding: 6px 8px;
    margin: 0 0 14px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  #wv2-open-ext {
    background: #d97724;
    color: #fff;
    border: 1px solid #f09547;
    border-radius: 4px;
    font-size: 12px;
    font-weight: 600;
    padding: 8px 16px;
    cursor: pointer;
  }
  #wv2-open-ext:hover {
    background: #e5832e;
  }
`;

export const CARD_BACKGROUND = '#181c22';

/** Builds CSP-compliant dark styled offline info card shown before or without an online Navigate URI. */
export function buildOfflineCard(): { markup: string; styles: string[] } {
  const markup =
    `<!doctype html><html lang="ja"><head><meta charset="utf-8"></head><body>` +
    `<div class="card">` +
    `<div class="badge">Signature Studio</div>` +
    `<div class="host">オフラインモード</div>` +
    `<p class="desc">オンラインコンテンツは現在オフラインのため表示できません。外部リンクが開かれた場合はブラウザで開くことができます。</p>` +
    `</div></body></html>`;
  return { markup, styles: [EXTERNAL_CARD_CSS] };
}

/** Builds CSP-compliant markup + CSSOM stylesheet for a non-embeddable external http(s):// WebView2 target. */
export function buildExternalCard(url: string): { markup: string; styles: string[] } {
  let host = url;
  try {
    host = new URL(url).hostname || url;
  } catch {
    /* keep raw url */
  }
  const safeHost = escapeHtml(host);
  const safeUrl = escapeHtml(url);
  const markup =
    `<!doctype html><html lang="ja"><head><meta charset="utf-8"></head><body>` +
    `<div class="card">` +
    `<div class="badge">Signature Studio</div>` +
    `<div class="host">${safeHost}</div>` +
    `<p class="desc">このオンラインページはブラウザのセキュリティ制限（COEP / 埋め込み禁止）のためアプリ内に直接表示できません。</p>` +
    `<div class="url" title="${safeUrl}">${safeUrl}</div>` +
    `<button id="wv2-open-ext" type="button">ブラウザで開く</button>` +
    `</div></body></html>`;
  return { markup, styles: [EXTERNAL_CARD_CSS] };
}

function isWs(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}
function isAsciiAlpha(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}
function isTagNameChar(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return isAsciiAlpha(ch) || (c >= 48 && c <= 57) || ch === '-' || ch === ':' || ch === '_';
}

function stripDangerousAttrs(tag: string): string {
  const n = tag.length;
  let i = 1;
  while (i < n && isTagNameChar(tag[i]!)) i++;
  let out = tag.slice(0, i);
  while (i < n) {
    const wsStart = i;
    while (i < n && isWs(tag[i]!)) i++;
    if (i >= n || tag[i] === '>' || (tag[i] === '/' && tag[i + 1] === '>')) {
      out += tag.slice(i);
      break;
    }
    const nameStart = i;
    while (i < n && !isWs(tag[i]!) && tag[i] !== '=' && tag[i] !== '>' && tag[i] !== '/') i++;
    const name = tag.slice(nameStart, i).toLowerCase();
    let j = i;
    while (j < n && isWs(tag[j]!)) j++;
    let val = '';
    if (j < n && tag[j] === '=') {
      j++;
      while (j < n && isWs(tag[j]!)) j++;
      if (j < n && (tag[j] === '"' || tag[j] === "'")) {
        const q = tag[j]!;
        const vStart = ++j;
        while (j < n && tag[j] !== q) j++;
        val = tag.slice(vStart, j);
        if (j < n && tag[j] === q) j++;
      } else {
        const vStart = j;
        while (j < n && !isWs(tag[j]!) && tag[j] !== '>') j++;
        val = tag.slice(vStart, j);
      }
      i = j;
    }
    const v = val.trim().toLowerCase();
    const badUrl = v.startsWith('javascript:') || v.startsWith('data:') || v.startsWith('vbscript:');
    const drop = name.startsWith('on') || ((name === 'href' || name === 'src') && badUrl);
    if (!drop) out += tag.slice(wsStart, i);
  }
  return out;
}

/** the document without its scripts and its event handlers (Issue #1419): character-tokenized without HTML regexes */
export function withoutScripts(html: string): string {
  const n = html.length;
  let out = '';
  let inScript = false;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      if (!inScript) out += html.slice(i);
      break;
    }
    if (!inScript) out += html.slice(i, lt);
    let end = lt + 1;
    let quote = '';
    while (end < n) {
      const ch = html[end]!;
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        end++;
        break;
      }
      end++;
    }
    const tag = html.slice(lt, end);
    let p = 1;
    const isClose = tag[p] === '/';
    if (isClose) p++;
    while (p < tag.length && isWs(tag[p]!)) p++;
    const nameStart = p;
    while (p < tag.length && isTagNameChar(tag[p]!)) p++;
    const tagName = tag.slice(nameStart, p).toLowerCase();
    if (tagName === 'script') {
      if (isClose) inScript = false;
      else if (!tag.endsWith('/>')) inScript = true;
    } else if (!inScript) {
      out += !isClose && tagName.length > 0 && isAsciiAlpha(tagName[0]!) ? stripDangerousAttrs(tag) : tag;
    }
    i = end;
  }
  return out;
}

/** the document without what the page's CSP (shared/headers.ts: style-src and font-src 'self') stops in the frame: its inline style attributes and its data: fonts (Issue #1419);
 *  each one logs an error on every load. A font that cannot load is the fallback font, which is the face's look without the rule */
export function withoutCspBlocked(html: string): string {
  return html
    .replace(/<[a-z][^>]*>/gi, (tag) => tag.replace(/\sstyle\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+)/gi, ''))
    .replace(/@font-face\s*\{[^}]*\bdata:[^}]*\}/gi, '');
}

/** a reference that names a file of the bundle (not an absolute URL, a fragment, or a root-relative path) */
export const isRelativeRef = (v: string): boolean => v !== '' && !/^([a-z][a-z0-9+.-]*:|#|\/)/i.test(v);

/** the path of `rel` under `dir` ('System/Internet/' + '../x.png' is 'System/x.png') */
export function joinPath(dir: string, rel: string): string {
  const out: string[] = [];
  for (const part of (dir + rel).split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

/** the references of the document (src and href attributes, url(...) of its styles) that name a resource of the bundle: each becomes a blob: URL made by `url`; the others are left as they are */
export async function rewriteRefs(
  html: string,
  dir: string,
  resource: (path: string) => Promise<Uint8Array | null>,
  url: (bytes: Uint8Array, path: string) => string,
): Promise<string> {
  const attr = /(\s(?:src|href)=)(["'])([^"']*)\2/gi;
  const css = /url\((["']?)([^"')]*)\1\)/gi;
  const rels = new Set<string>();
  for (const m of html.matchAll(attr)) if (isRelativeRef(m[3] ?? '')) rels.add(m[3] as string);
  for (const m of html.matchAll(css)) if (isRelativeRef(m[2] ?? '')) rels.add(m[2] as string);
  const to = new Map<string, string>();
  for (const rel of rels) {
    const path = joinPath(dir, rel);
    const bytes = await resource(`resources/${path}`);
    if (bytes) to.set(rel, url(bytes, path));
  }
  if (to.size === 0) return html;
  return html
    .replace(attr, (whole, pre: string, q: string, v: string) => (to.has(v) ? `${pre}${q}${to.get(v)}${q}` : whole))
    .replace(css, (whole, q: string, v: string) => (to.has(v) ? `url(${q}${to.get(v)}${q})` : whole));
}

/** the directory of a resource path ('resources/System/Internet/a.html' is 'System/Internet/') */
export function dirOf(resourcePath: string): string {
  const p = resourcePath.replace(/^resources\//, '');
  return p.slice(0, p.lastIndexOf('/') + 1);
}

export interface FaceHost {
  /** CSS pixels per guest pixel of the desktop */
  scale(): number;
  /** the bytes of a lazy file of the bundle, once it has arrived; null when the bundle has no such file or its download failed */
  resource(path: string): Promise<Uint8Array | null>;
  /** the document of the navigation for controller `id` has loaded */
  loaded(id: number): void;
  /** a message the document posted (window.chrome.webview.postMessage) */
  posted(json: string): void;
  /** opens a validated http(s):// URL in a real browser tab */
  openExternal?(url: string): void;
  log(level: 'info' | 'warn' | 'error', text: string): void;
}

type FaceWindow = Window & { chrome?: unknown; CSSStyleSheet: new () => CSSStyleSheet };

interface FaceInstance {
  readonly id: number;
  wrap: HTMLElement | null;
  frame: HTMLIFrameElement | null;
  bounds: FaceBounds | null;
  origin: { x: number; y: number } | null;
  front: number[];
  clipValue: string;
  visible: boolean;
  navSeq: number;
  awaitingLoad: boolean;
  hasContent: boolean;
  useCardBg: boolean;
  externalUrl: string | null;
  styles: string[];
  blobUrls: string[];
  listeners: ((e: { data: string }) => void)[];
}

/** Manages isolated WebView2 face instances keyed by controller id. */
export class WebView2Face {
  private readonly faces = new Map<number, FaceInstance>();
  private lastActiveId: number | null = null;
  private readonly root: HTMLElement;
  private readonly host: FaceHost;

  constructor(root: HTMLElement, host: FaceHost) {
    this.root = root;
    this.host = host;
  }

  /** Number of currently active WebView2 controller instances */
  get count(): number {
    return this.faces.size;
  }

  private getOrCreate(id: number): FaceInstance {
    let inst = this.faces.get(id);
    if (!inst) {
      inst = {
        id,
        wrap: null,
        frame: null,
        bounds: null,
        origin: null,
        front: [],
        clipValue: '',
        visible: true,
        navSeq: 0,
        awaitingLoad: false,
        hasContent: false,
        useCardBg: true,
        externalUrl: null,
        styles: [],
        blobUrls: [],
        listeners: [],
      };
      this.faces.set(id, inst);
    }
    this.lastActiveId = id;
    return inst;
  }

  handle(m: Extract<FromWorker, { t: 'webview2' }>): void {
    const id = m.id;
    if (m.op === 'close') {
      this.close(id);
      return;
    }
    const inst = this.getOrCreate(id);
    switch (m.op) {
      case 'bounds':
        inst.bounds = { left: m.left, top: m.top, right: m.right, bottom: m.bottom };
        inst.origin = m.originX !== null && m.originY !== null ? { x: m.originX, y: m.originY } : null;
        this.ensure(inst);
        this.place(inst);
        this.clip(inst);
        break;
      case 'visible':
        inst.visible = m.visible;
        this.ensure(inst);
        if (inst.wrap) inst.wrap.style.display = inst.visible ? '' : 'none';
        break;
      case 'front':
        inst.front = m.rects;
        this.clip(inst);
        break;
      case 'navigate':
        void this.navigate(inst, m.uri, m.resource);
        break;
      case 'post':
        this.send(inst, m.json);
        break;
      case 'exec':
        this.host.log(
          'info',
          `the engine runs a script in WebView2 #${id} (${m.script.length} characters): the page does not run it`,
        );
        break;
    }
  }

  /** Destroys ONLY controller `id`'s DOM wrapper, iframe, and blob URLs, leaving all other controllers intact. */
  close(id: number): void {
    const inst = this.faces.get(id);
    if (!inst) return;
    inst.navSeq++;
    this.revokeBlobs(inst);
    inst.wrap?.remove();
    inst.wrap = null;
    inst.frame = null;
    inst.listeners = [];
    this.faces.delete(id);
    if (this.lastActiveId === id) {
      let next: number | null = null;
      for (const k of this.faces.keys()) next = k;
      this.lastActiveId = next;
    }
  }

  /** the desktop was laid out again: the scale may have changed */
  relayout(): void {
    for (const inst of this.faces.values()) {
      this.place(inst);
      this.clip(inst);
    }
  }

  /** the windows painted over controller `id`'s face (or the last active face when omitted): l, t, r, b each in guest pixels */
  frontRects(id?: number): number[] {
    if (id !== undefined) return this.faces.get(id)?.front.slice() ?? [];
    if (this.lastActiveId !== null) {
      const cur = this.faces.get(this.lastActiveId);
      if (cur) return cur.front.slice();
    }
    const first = this.faces.values().next().value;
    return first ? first.front.slice() : [];
  }

  private revokeBlobs(inst: FaceInstance): void {
    for (const u of inst.blobUrls) {
      try {
        URL.revokeObjectURL(u);
      } catch {
        /* ignore */
      }
    }
    inst.blobUrls = [];
  }

  /** Issue #1376: each face shows only the part of its rectangle that no window painted over it covers */
  private clip(inst: FaceInstance): void {
    if (!inst.frame) return;
    let d = '';
    if (inst.bounds) {
      const k = this.host.scale();
      const r = faceRect(inst.bounds, inst.origin, k);
      const over: Box[] = [];
      for (let i = 0; i + 3 < inst.front.length; i += 4) {
        const [l, t, rt, b] = inst.front.slice(i, i + 4) as [number, number, number, number];
        over.push({ left: l * k - r.left, top: t * k - r.top, right: rt * k - r.left, bottom: b * k - r.top });
      }
      d = faceClipPath({ left: 0, top: 0, right: r.width, bottom: r.height }, over);
    }
    if (d === inst.clipValue) return;
    inst.clipValue = d;
    const occluded = d === FULLY_OCCLUDED_CLIP;
    inst.frame.style.clipPath = d;
    inst.frame.style.visibility = occluded ? 'hidden' : '';
    inst.frame.style.pointerEvents = occluded ? 'none' : 'auto';
  }

  private ensure(inst: FaceInstance): void {
    if (inst.frame) return;
    const wrap = document.createElement('div');
    wrap.style.position = 'absolute';
    wrap.style.left = '0';
    wrap.style.top = '0';
    wrap.style.right = '0';
    wrap.style.bottom = '0';
    wrap.style.overflow = 'hidden';
    wrap.style.pointerEvents = 'none';
    wrap.style.display = inst.visible ? '' : 'none';
    const frame = document.createElement('iframe');
    frame.setAttribute(FACE_ATTR, '1');
    frame.setAttribute(FACE_ID_ATTR, String(inst.id));
    frame.title = `WebView2 #${inst.id}`;
    frame.style.position = 'absolute';
    frame.style.border = '0';
    frame.style.margin = '0';
    frame.style.padding = '0';
    frame.style.background = CARD_BACKGROUND;
    frame.style.pointerEvents = 'auto';
    frame.addEventListener('load', () => this.onLoad(inst));
    wrap.append(frame);
    this.root.append(wrap);
    inst.wrap = wrap;
    inst.frame = frame;
    const offline = buildOfflineCard();
    inst.styles = offline.styles;
    inst.externalUrl = null;
    inst.useCardBg = true;
    inst.hasContent = true;
    inst.awaitingLoad = false;
    frame.srcdoc = withStrictDocCsp(offline.markup);
  }

  private onLoad(inst: FaceInstance): void {
    if (!this.faces.has(inst.id)) return;
    if (inst.frame) this.install(inst, inst.frame);
    if (!inst.awaitingLoad) return;
    inst.awaitingLoad = false;
    this.host.loaded(inst.id);
  }

  /** the document's background, its styles (as style sheets), the external-link button handler, and the bridge (window.chrome.webview) */
  private install(inst: FaceInstance, frame: HTMLIFrameElement): void {
    const win = frame.contentWindow as FaceWindow | null;
    const doc = frame.contentDocument;
    if (!win || !doc) {
      this.host.log('warn', `the face #${inst.id} has no document to set up`);
      return;
    }
    suppressContextMenu(doc);
    doc.documentElement.style.background = inst.useCardBg ? CARD_BACKGROUND : FACE_BACKGROUND;
    if (inst.styles.length > 0 && typeof win.CSSStyleSheet === 'function') {
      doc.adoptedStyleSheets = inst.styles.map((css) => {
        const sheet = new win.CSSStyleSheet();
        sheet.replaceSync(css);
        return sheet;
      });
    } else if (doc.adoptedStyleSheets && doc.adoptedStyleSheets.length > 0) {
      doc.adoptedStyleSheets = [];
    }
    if (inst.externalUrl) {
      const targetUrl = inst.externalUrl;
      const btn = doc.getElementById('wv2-open-ext');
      btn?.addEventListener('click', () => {
        this.host.openExternal?.(targetUrl);
      });
    }
    inst.listeners = [];
    win.chrome = {
      webview: {
        postMessage: (m: unknown) => this.host.posted(typeof m === 'string' ? m : JSON.stringify(m)),
        addEventListener: (type: string, fn: (e: { data: string }) => void) => {
          if (type === 'message') inst.listeners.push(fn);
        },
        removeEventListener: (_type: string, fn: (e: { data: string }) => void) => {
          inst.listeners = inst.listeners.filter((g) => g !== fn);
        },
      },
    };
  }

  private place(inst: FaceInstance): void {
    if (!inst.frame || !inst.bounds) return;
    const r = faceRect(inst.bounds, inst.origin, this.host.scale());
    const s = inst.frame.style;
    s.left = `${r.left}px`;
    s.top = `${r.top}px`;
    s.width = `${r.width}px`;
    s.height = `${r.height}px`;
  }

  private async navigate(inst: FaceInstance, uri: string, resource: string | null): Promise<void> {
    this.ensure(inst);
    const seq = ++inst.navSeq;
    const bytes = resource === null ? null : await this.host.resource(resource);
    if (seq !== inst.navSeq || !inst.frame || !this.faces.has(inst.id)) return;
    const newBlobs: string[] = [];
    let markup = '',
      styles: string[] = [],
      externalUrl: string | null = null,
      useCardBg = false;
    if (bytes && resource !== null) {
      const html = new TextDecoder().decode(bytes);
      const refs = await rewriteRefs(
        withoutCspBlocked(withoutScripts(html)),
        dirOf(resource),
        (p) => this.host.resource(p),
        (b) => {
          const u = URL.createObjectURL(
            new Blob([b.slice().buffer as ArrayBuffer], { type: 'application/octet-stream' }),
          );
          newBlobs.push(u);
          return u;
        },
      );
      ({ markup, styles } = splitStyles(refs));
    } else {
      const safeExt = isSafeExternalUrl(uri);
      useCardBg = true;
      if (safeExt !== null) {
        externalUrl = safeExt;
        ({ markup, styles } = buildExternalCard(safeExt));
      } else {
        ({ markup, styles } = buildOfflineCard());
      }
    }
    if (seq !== inst.navSeq || !inst.frame || !this.faces.has(inst.id)) {
      for (const u of newBlobs) URL.revokeObjectURL(u);
      return;
    }
    this.revokeBlobs(inst);
    inst.blobUrls = newBlobs;
    inst.styles = styles;
    inst.externalUrl = externalUrl;
    inst.useCardBg = useCardBg;
    inst.frame.style.background = useCardBg ? CARD_BACKGROUND : FACE_BACKGROUND;
    inst.hasContent = true;
    inst.awaitingLoad = true;
    inst.frame.srcdoc = withStrictDocCsp(markup);
  }

  /** FL → page: the message reaches the listeners the document added (PostWebMessageAsJson) */
  private send(inst: FaceInstance, json: string): void {
    for (const fn of inst.listeners) fn({ data: json });
  }
}
