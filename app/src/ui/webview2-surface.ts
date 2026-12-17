// Issue #1362 / Multi-WebView2 isolation / L-106 Real Online WebView2 Host:
// Hosts one isolated bare iframe per active WebView2 controller id over the desktop canvas.
// Zero custom UI, zero fake offline cards, zero fake external-link cards:
//   - Allowlisted online http(s):// URLs load LIVE via the same-origin reverse proxy (/_wv2/<host>/<path>)
//     carrying COEP: require-corp + CORP: same-origin + /_wv2-bridge.js (full window.chrome.webview & ExecuteScript).
//   - Non-allowlisted http(s):// URLs open directly in a real browser tab via host.openExternal.
//   - Bundled local file:// installer assets load from lazy resources via CSSOM stylesheets.
import { toWv2ProxyUrl } from '../../shared/net-proxy.ts';
import { isSafeExternalUrl } from '../engine/open-url.ts';
import type { FromWorker } from '../engine/protocol.ts';
import type { WebView2EngineOp, WebView2ReplyKind } from '../engine/wasm-runtime.ts';
import { resourceOf } from '../engine/webview2-log.ts';
import { suppressContextMenu } from '../input/context-menu.ts';

/** the mark this Issue puts on each face's iframe (tools/browser-panel/measure.mjs counts the iframes that carry it) */
export const FACE_ATTR = 'data-ss-webview2';
/** per-controller id attribute placed on each face's iframe */
export const FACE_ID_ATTR = 'data-ss-webview2-id';
/** what the face shows where its document has no background: the desktop's colour (ss_desk.h SS_DESK_BACKGROUND) */
export const FACE_BACKGROUND = '#05070a';
/**
 * the sandbox of an online page's frame (Issue A-01): without allow-same-origin the page has an opaque origin, so it cannot reach the app's
 * DOM, window.__app, or OPFS. An opaque origin is the string 'null' (a MessageEvent's origin, and the only origin the bridge's messages carry).
 * Its cost: the page's localStorage and sessionStorage throw SecurityError (the E2E smoke-dpr1 and smoke-dpr2 runs of PR #1932 show it).
 */
export const FACE_SANDBOX = 'allow-scripts allow-forms allow-popups';
const OPAQUE_ORIGIN = 'null';

/** a page may not open the app's own origin: a /_wv2/ path there would run as the app's top-level document (Issue A-01) */
function isAppOrigin(url: string): boolean {
  return typeof window !== 'undefined' && !!window.location?.origin && new URL(url).origin === window.location.origin;
}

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

/** the document without what the page's CSP stops in a local bundled srcdoc frame (Issue #1419) */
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

/** the references of the document (src and href attributes, url(...) of its styles) that name a resource of the bundle */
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
  /** bidirectional reply to engine (WebMessageReceived, ExecuteScript result, NewWindowRequested) */
  reply?(id: number, kind: WebView2ReplyKind, seq: number, payload: string): void;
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
  isProxied: boolean;
  styles: string[];
  blobUrls: string[];
  listeners: ((e: { data: string }) => void)[];
  initScripts: string[];
  pendingExecs: { seq: number; script: string }[];
  pendingPosts: string[];
  /** the port to the loaded online page: the page's bridge takes it at load, and the app posts to the page through it only */
  channel: MessagePort | null;
}

/** Manages isolated WebView2 face instances keyed by controller id (zero custom UI / zero offline cards). */
export class WebView2Face {
  private readonly faces = new Map<number, FaceInstance>();
  private lastActiveId: number | null = null;
  private readonly root: HTMLElement;
  private readonly host: FaceHost;
  private readonly onMsg: (ev: MessageEvent) => void;

  constructor(root: HTMLElement, host: FaceHost) {
    this.root = root;
    this.host = host;
    this.onMsg = (ev: MessageEvent) => this.handleFrameMessage(ev);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('message', this.onMsg);
    }
  }

  /** Number of currently active WebView2 controller instances */
  get count(): number {
    return this.faces.size;
  }

  dispose(): void {
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('message', this.onMsg);
    }
    for (const id of this.faces.keys()) this.close(id);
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
        isProxied: false,
        styles: [],
        blobUrls: [],
        listeners: [],
        initScripts: [],
        pendingExecs: [],
        pendingPosts: [],
        channel: null,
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
        this.execScript(inst, 0, m.script);
        break;
    }
  }

  /** Handles untruncated WebView2 operations forwarded from env.ss_js_wv2_op. */
  handleOp(m: WebView2EngineOp): void {
    const inst = this.getOrCreate(m.id);
    switch (m.op) {
      case 'navigate':
        void this.navigate(inst, m.data, resourceOf(m.data));
        break;
      case 'nav-html':
        this.navigateToHtml(inst, m.data);
        break;
      case 'post':
        this.send(inst, m.data);
        break;
      case 'exec':
        this.execScript(inst, m.seq, m.data);
        break;
      case 'add-script':
        inst.initScripts.push(m.data);
        if (inst.isProxied && !inst.awaitingLoad) this.postToFrame(inst, { __wv2: 'exec', seq: 0, script: m.data });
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
    inst.pendingExecs = [];
    inst.pendingPosts = [];
    inst.channel = null;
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
    frame.style.background = FACE_BACKGROUND;
    frame.style.pointerEvents = 'auto';
    frame.addEventListener('load', () => this.onLoad(inst));
    wrap.append(frame);
    this.root.append(wrap);
    inst.wrap = wrap;
    inst.frame = frame;
  }

  private onLoad(inst: FaceInstance): void {
    if (!this.faces.has(inst.id)) return;
    if (inst.frame) this.install(inst, inst.frame);
    const wasAwaiting = inst.awaitingLoad;
    inst.awaitingLoad = false;
    if (inst.isProxied) {
      this.openChannel(inst);
      for (const initScript of inst.initScripts) {
        this.postToFrame(inst, { __wv2: 'exec', seq: 0, script: initScript });
      }
      const queuedPosts = inst.pendingPosts.splice(0);
      for (const json of queuedPosts) this.postToFrame(inst, { __wv2: 'post', payload: json });
      const queuedExecs = inst.pendingExecs.splice(0);
      for (const q of queuedExecs) this.postToFrame(inst, { __wv2: 'exec', seq: q.seq, script: q.script });
    } else if (inst.pendingExecs.length > 0) {
      const queuedExecs = inst.pendingExecs.splice(0);
      for (const q of queuedExecs) {
        if (q.seq > 0) this.host.reply?.(inst.id, 'exec-result', q.seq, 'null');
      }
    }
    if (wasAwaiting) this.host.loaded(inst.id);
  }

  private install(inst: FaceInstance, frame: HTMLIFrameElement): void {
    const win = frame.contentWindow as FaceWindow | null;
    const doc = frame.contentDocument;
    if (!win || !doc) return;
    suppressContextMenu(doc);
    if (!inst.isProxied) {
      doc.documentElement.style.background = FACE_BACKGROUND;
      if (inst.styles.length > 0 && typeof win.CSSStyleSheet === 'function') {
        doc.adoptedStyleSheets = inst.styles.map((css) => {
          const sheet = new win.CSSStyleSheet();
          sheet.replaceSync(css);
          return sheet;
        });
      } else if (doc.adoptedStyleSheets && doc.adoptedStyleSheets.length > 0) {
        doc.adoptedStyleSheets = [];
      }
      inst.listeners = [];
      win.chrome = {
        webview: {
          postMessage: (m: unknown) => {
            const json = typeof m === 'string' ? m : JSON.stringify(m);
            this.host.posted(json);
            this.host.reply?.(inst.id, 'message', 0, json);
          },
          addEventListener: (type: string, fn: (e: { data: string }) => void) => {
            if (type === 'message') inst.listeners.push(fn);
          },
          removeEventListener: (_type: string, fn: (e: { data: string }) => void) => {
            inst.listeners = inst.listeners.filter((g) => g !== fn);
          },
        },
      };
    }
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

  /**
   * The bridge of a loaded online page takes one port from the app (Issue A-01): an opaque-origin frame cannot be named by a targetOrigin,
   * so the app's messages reach only the document that took the port, and a document that navigates away takes none of the later ones.
   */
  private openChannel(inst: FaceInstance): void {
    inst.channel = null;
    const win = inst.frame?.contentWindow;
    if (!win || typeof win.postMessage !== 'function') return;
    const ch = new MessageChannel();
    inst.channel = ch.port1;
    win.postMessage({ __wv2: 'init' }, '*', [ch.port2]);
  }

  private postToFrame(inst: FaceInstance, msg: Record<string, unknown>): void {
    inst.channel?.postMessage(msg);
  }

  private handleFrameMessage(ev: MessageEvent): void {
    if (ev.origin !== OPAQUE_ORIGIN) return;
    const data = ev.data as {
      __wv2?: unknown;
      seq?: unknown;
      payload?: unknown;
      url?: unknown;
      host?: unknown;
      prop?: unknown;
      value?: unknown;
    } | null;
    if (!data || typeof data !== 'object' || typeof data.__wv2 !== 'string') return;
    let owner: FaceInstance | null = null;
    for (const inst of this.faces.values()) {
      if (inst.frame && inst.frame.contentWindow === ev.source) {
        owner = inst;
        break;
      }
    }
    if (!owner) return;
    if (data.__wv2 === 'message' && typeof data.payload === 'string') {
      this.host.posted(data.payload);
      this.host.reply?.(owner.id, 'message', 0, data.payload);
    } else if (data.__wv2 === 'exec-result' && typeof data.payload === 'string') {
      const seq = typeof data.seq === 'number' ? data.seq | 0 : 0;
      if (seq > 0) this.host.reply?.(owner.id, 'exec-result', seq, data.payload);
    } else if (data.__wv2 === 'new-window' && typeof data.url === 'string') {
      const safe = isSafeExternalUrl(data.url);
      if (safe !== null && !isAppOrigin(safe)) {
        if (this.host.reply) this.host.reply(owner.id, 'new-window', 0, safe);
        else this.host.openExternal?.(safe);
      }
    } else if (data.__wv2 === 'host-set' && typeof data.host === 'string' && typeof data.prop === 'string') {
      const payload = JSON.stringify({ h: data.host, p: data.prop, v: data.value ?? null });
      this.host.reply?.(owner.id, 'host-set', 0, payload);
    }
  }

  private navigateToHtml(inst: FaceInstance, html: string): void {
    this.ensure(inst);
    inst.navSeq++;
    this.revokeBlobs(inst);
    this.discardQueued(inst);
    inst.isProxied = false;
    inst.channel = null;
    const { markup, styles } = splitStyles(withoutCspBlocked(withoutScripts(html)));
    inst.styles = styles;
    inst.awaitingLoad = true;
    if (inst.frame) {
      inst.frame.removeAttribute('sandbox');
      inst.frame.removeAttribute('src');
      inst.frame.srcdoc = withStrictDocCsp(markup);
    }
  }

  private async navigate(inst: FaceInstance, uri: string, resource: string | null): Promise<void> {
    this.ensure(inst);
    const seq = ++inst.navSeq;

    // 1. Online allowlisted http(s):// URL -> live same-origin reverse proxy (/_wv2/<host>/<path>)
    const proxied = toWv2ProxyUrl(uri);
    if (proxied !== null) {
      this.revokeBlobs(inst);
      this.discardQueued(inst);
      inst.styles = [];
      inst.isProxied = true;
      inst.channel = null;
      inst.awaitingLoad = true;
      if (inst.frame) {
        inst.frame.setAttribute('sandbox', FACE_SANDBOX);
        inst.frame.removeAttribute('srcdoc');
        inst.frame.src = proxied;
      }
      this.host.log('info', `WebView2 #${inst.id} loading live online URL via proxy: ${proxied}`);
      return;
    }

    // 2. Non-allowlisted external http(s):// URL -> open directly in a real browser tab (zero custom card)
    const safeExt = isSafeExternalUrl(uri);
    if (safeExt !== null) {
      this.host.openExternal?.(safeExt);
      this.host.loaded(inst.id);
      return;
    }

    // 3. Bundled local file:// FL installer asset (e.g. local HTML page inside resources/)
    this.discardQueued(inst);
    const bytes = resource === null ? null : await this.host.resource(resource);
    if (seq !== inst.navSeq || !inst.frame || !this.faces.has(inst.id)) return;
    const newBlobs: string[] = [];
    let markup = '';
    let styles: string[] = [];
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
    }
    if (seq !== inst.navSeq || !inst.frame || !this.faces.has(inst.id)) {
      for (const u of newBlobs) URL.revokeObjectURL(u);
      return;
    }
    this.revokeBlobs(inst);
    inst.blobUrls = newBlobs;
    inst.styles = styles;
    inst.isProxied = false;
    inst.channel = null;
    inst.awaitingLoad = true;
    // a post that arrived while the bundled page was being read waited for the earlier online page: it is dropped here too
    this.discardQueued(inst);
    // the bundled page is script-stripped and reached from the app (install), so it keeps the app's origin: no sandbox
    inst.frame.removeAttribute('sandbox');
    inst.frame.removeAttribute('src');
    inst.frame.srcdoc = withStrictDocCsp(markup);
  }

  /**
   * A new navigation replaces the page that the queue waited for (Issue A-12): its posts are dropped, and each execution that waited is
   * answered null, so that no caller hangs and no script of the earlier page runs on the new one.
   */
  private discardQueued(inst: FaceInstance): void {
    inst.pendingPosts.splice(0);
    const execs = inst.pendingExecs.splice(0);
    for (const q of execs) if (q.seq > 0) this.host.reply?.(inst.id, 'exec-result', q.seq, 'null');
  }

  /** FL -> page: PostWebMessageAsJson / PostWebMessageAsString */
  private send(inst: FaceInstance, json: string): void {
    if (inst.isProxied) {
      if (inst.awaitingLoad) {
        inst.pendingPosts.push(json);
      } else {
        this.postToFrame(inst, { __wv2: 'post', payload: json });
      }
      return;
    }
    for (const fn of inst.listeners) fn({ data: json });
  }

  /** FL -> page: ExecuteScript with completion seq */
  private execScript(inst: FaceInstance, seq: number, script: string): void {
    if (!inst.isProxied) {
      if (seq > 0) this.host.reply?.(inst.id, 'exec-result', seq, 'null');
      return;
    }
    if (inst.awaitingLoad) {
      inst.pendingExecs.push({ seq, script });
      return;
    }
    this.postToFrame(inst, { __wv2: 'exec', seq, script });
  }
}
