import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeText, resourceOf, webView2Message } from '../../src/engine/webview2-log.ts';
import {
  dirOf,
  FACE_ATTR,
  FACE_BACKGROUND,
  FACE_ID_ATTR,
  FULLY_OCCLUDED_CLIP,
  faceClipPath,
  faceRect,
  joinPath,
  rewriteRefs,
  splitStyles,
  subtractBoxes,
  WebView2Face,
  withoutCspBlocked,
  withoutScripts,
} from '../../src/ui/webview2-surface.ts';

class FakeNode {
  readonly tag: string;
  readonly children: FakeNode[] = [];
  parent: FakeNode | null = null;
  readonly style: Record<string, string> = {};
  readonly attrs = new Map<string, string>();
  title = '';
  src = '';
  srcdoc = '';
  /** the messages the window received without a port (an online page takes its port at load, so none is expected here) */
  readonly posted: unknown[] = [];
  /** the ports the window received (Issue A-01: the app's messages to an online page go through the port it took) */
  readonly ports: MessagePort[] = [];
  readonly contentWindow = {
    postMessage: (m: unknown, _targetOrigin?: string, transfer?: MessagePort[]) => {
      if (transfer) this.ports.push(...transfer);
      else this.posted.push(m);
    },
  };
  private readonly listeners = new Map<string, (() => void)[]>();
  constructor(tag: string) {
    this.tag = tag;
  }
  append(...kids: FakeNode[]): void {
    for (const k of kids) {
      k.remove();
      k.parent = this;
      this.children.push(k);
    }
  }
  remove(): void {
    if (this.parent) {
      const idx = this.parent.children.indexOf(this);
      if (idx >= 0) this.parent.children.splice(idx, 1);
      this.parent = null;
    }
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
  }
  removeAttribute(k: string): void {
    this.attrs.delete(k);
    if (k === 'srcdoc') this.srcdoc = '';
    if (k === 'src') this.src = '';
  }
  addEventListener(type: string, fn: () => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  emit(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn();
  }
}

/** the first `n` messages that `port` receives */
function receive(port: MessagePort, n: number): Promise<unknown[]> {
  return new Promise((resolve) => {
    const got: unknown[] = [];
    port.addEventListener('message', (e: MessageEvent) => {
      got.push(e.data);
      if (got.length === n) {
        port.close();
        resolve(got);
      }
    });
    port.start();
  });
}

describe('the WebView2 model lines the page needs (Issue #1362 & Multi-WebView2 isolation)', () => {
  it('reads the controller bounds with the window origin and requires explicit id=', () => {
    expect(
      webView2Message('webview2: put_Bounds (ICoreWebView2Controller) id=1 bounds=0,0,365,299 origin=-5,139'),
    ).toEqual({
      t: 'webview2',
      id: 1,
      op: 'bounds',
      left: 0,
      top: 0,
      right: 365,
      bottom: 299,
      originX: -5,
      originY: 139,
    });
    expect(
      webView2Message('webview2: put_Bounds (ICoreWebView2Controller) bounds=0,0,365,299 origin=-5,139'),
    ).toBeNull();
    expect(
      webView2Message('webview2: put_Bounds (ICoreWebView2Controller) id=2 bounds=0,0,364,905 origin=none'),
    ).toEqual({
      t: 'webview2',
      id: 2,
      op: 'bounds',
      left: 0,
      top: 0,
      right: 364,
      bottom: 905,
      originX: null,
      originY: null,
    });
  });

  it('reads visibility, Close, and Navigate (local bundle and external https://)', () => {
    expect(webView2Message('[err] webview2: put_IsVisible (ICoreWebView2Controller) id=1 isVisible=0')).toEqual({
      t: 'webview2',
      id: 1,
      op: 'visible',
      visible: false,
    });
    expect(webView2Message('webview2: Close (ICoreWebView2Controller) id=2')).toEqual({
      t: 'webview2',
      id: 2,
      op: 'close',
    });
    const line =
      'webview2: Navigate (ICoreWebView2) id=1 uri="file://C:\\\\Program Files\\\\Image-Line\\\\FL Studio 21\\\\System\\\\Internet\\\\error-offline.html" units=82';
    expect(webView2Message(line)).toEqual({
      t: 'webview2',
      id: 1,
      op: 'navigate',
      uri: 'file://C:\\Program Files\\Image-Line\\FL Studio 21\\System\\Internet\\error-offline.html',
      resource: 'resources/System/Internet/error-offline.html',
    });
    expect(
      webView2Message('webview2: Navigate (ICoreWebView2) id=2 uri="https://www.image-line.com/buy" units=30'),
    ).toEqual({
      t: 'webview2',
      id: 2,
      op: 'navigate',
      uri: 'https://www.image-line.com/buy',
      resource: null,
    });
  });

  it('skips the fire lines, the other methods, and a text that the model cut', () => {
    expect(webView2Message('webview2: fire NavigationStarting (ICoreWebView2) uri="about:blank"')).toBeNull();
    expect(webView2Message('webview2: get_Source (ICoreWebView2) -> "about:blank"')).toBeNull();
    expect(webView2Message('webview2: Navigate (ICoreWebView2) id=1 uri="file://…" units=1200')).toBeNull();
    expect(webView2Message('fle: something else')).toBeNull();
  });

  it('decodes the units of a text (the backslash doubled, the others as \\uXXXX)', () => {
    expect(decodeText('a\\\\b\\u0022c\\u00e9')).toBe('a\\b"cé');
    expect(resourceOf('https://example.invalid/x')).toBeNull();
  });

  it('reads a posted message and an executed script with controller id', () => {
    expect(
      webView2Message(
        'webview2: PostWebMessageAsJson (ICoreWebView2) id=3 message="\\u007b\\u0022a\\u0022:1\\u007d" units=7',
      ),
    ).toEqual({ t: 'webview2', id: 3, op: 'post', json: '{"a":1}' });
    expect(webView2Message('webview2: ExecuteScript (ICoreWebView2) id=3 script="1+1" units=3 handler=0x7f00')).toEqual(
      {
        t: 'webview2',
        id: 3,
        op: 'exec',
        script: '1+1',
      },
    );
  });
});

describe('the face of the Browser panel (Issue #1362)', () => {
  it('places the face at the window origin plus the bounds, in CSS pixels', () => {
    expect(faceRect({ left: 0, top: 0, right: 364, bottom: 905 }, { x: -5, y: 139 }, 1)).toEqual({
      left: -5,
      top: 139,
      width: 364,
      height: 905,
    });
    expect(faceRect({ left: 0, top: 0, right: 365, bottom: 329 }, null, 0.5)).toEqual({
      left: 0,
      top: 0,
      width: 182.5,
      height: 164.5,
    });
  });

  it('takes the style blocks out of the markup (the page makes them style sheets: the CSP refuses inline styles)', () => {
    const html =
      '<!DOCTYPE html>\n<html>\n<head>\n<style type="text/css">\n  body { color: red; }\n</style>\n<style>p{}</style>\n</head>\n<body><p>b</p></body></html>';
    const { markup, styles } = splitStyles(html);
    expect(styles).toEqual(['\n  body { color: red; }\n', 'p{}']);
    expect(markup).not.toContain('<style');
    expect(markup).toContain('<p>b</p>');
  });

  it('takes the scripts and the event handlers out of the markup (Issue #1419: a frame without allow-scripts logs an error for each, on every load)', () => {
    const html =
      '<body onload="f()"><p onclick="g()">b</p><script>f()</script><script src="x.js"></script><img src="a.png" alt="x" onerror=\'h()\'></body>';
    expect(withoutScripts(html)).toBe('<body><p>b</p><img src="a.png" alt="x"></body>');
    expect(withoutScripts('<p>no script</p>')).toBe('<p>no script</p>');
    expect(withoutScripts('<a href="javascript:alert(1)">x</a>')).toBe('<a>x</a>');
    expect(
      withoutScripts(
        '<Script language="Javascript">\ndocument.body.scroll="no"\n</script><form onSubmit="return jumpit()"><input type="text" value="http://"></form>',
      ),
    ).toBe('<form><input type="text" value="http://"></form>');
  });

  it('takes the inline style attributes and the data: fonts out (Issue #1419: the page CSP stops each one, and logs an error on every load)', () => {
    const html =
      '<svg version="1.1" style="enable-background:new 0 0 1 1;"><g>x</g></svg><style>@font-face {\n  font-family: \'gilroy\';\n  src: url(data:font/truetype;base64,AAAA) format(\'truetype\');\n}\np { color: red; }</style>';
    expect(withoutCspBlocked(html)).toBe('<svg version="1.1"><g>x</g></svg><style>\np { color: red; }</style>');
    expect(withoutCspBlocked('<p class="a">b</p>')).toBe('<p class="a">b</p>');
  });

  it('joins a reference to the directory of the document', () => {
    expect(joinPath('System/Internet/', 'img/a.png')).toBe('System/Internet/img/a.png');
    expect(joinPath('System/Internet/', '../Art/b.svg')).toBe('System/Art/b.svg');
    expect(dirOf('resources/System/Internet/error-offline.html')).toBe('System/Internet/');
  });

  it('rewrites the relative references that name a bundled resource, and leaves the others', async () => {
    const files = new Map([['resources/System/Internet/img/a.png', new Uint8Array([1, 2])]]);
    const html =
      '<img src="img/a.png"><a href="#offlineData">x</a><img src="https://example.invalid/z.png"><div style="background:url(img/a.png)"></div><img src="img/missing.png">';
    const out = await rewriteRefs(
      html,
      'System/Internet/',
      async (p) => files.get(p) ?? null,
      (b, p) => `blob:test/${p}:${b.length}`,
    );
    expect(out).toContain('src="blob:test/System/Internet/img/a.png:2"');
    expect(out).toContain('url(blob:test/System/Internet/img/a.png:2)');
    expect(out).toContain('href="#offlineData"');
    expect(out).toContain('src="https://example.invalid/z.png"');
    expect(out).toContain('src="img/missing.png"');
  });
});

describe('multi-WebView2 per-controller isolation', () => {
  const savedDoc = (globalThis as Record<string, unknown>).document;
  beforeEach(() => {
    (globalThis as Record<string, unknown>).document = { createElement: (tag: string) => new FakeNode(tag) };
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).document = savedDoc;
  });

  it('isolates bounds, visibility, navigation, and Close across sibling controllers', async () => {
    const root = new FakeNode('div');
    const loaded = vi.fn();
    const openExternal = vi.fn();
    const face = new WebView2Face(root as unknown as HTMLElement, {
      scale: () => 1,
      resource: async () => null,
      loaded,
      posted: () => {},
      openExternal,
      log: () => {},
    });

    // Controller 1: Browser Sounds panel
    face.handle({
      t: 'webview2',
      id: 1,
      op: 'bounds',
      left: 0,
      top: 0,
      right: 320,
      bottom: 900,
      originX: 0,
      originY: 120,
    });
    face.handle({ t: 'webview2', id: 1, op: 'navigate', uri: 'https://sounds.image-line.com/', resource: null });
    // Controller 2: Buy FL Studio dialog
    face.handle({
      t: 'webview2',
      id: 2,
      op: 'bounds',
      left: 0,
      top: 0,
      right: 600,
      bottom: 500,
      originX: 400,
      originY: 200,
    });
    face.handle({ t: 'webview2', id: 2, op: 'navigate', uri: 'https://www.image-line.com/buy', resource: null });
    await new Promise((r) => setTimeout(r, 10));

    expect(face.count).toBe(2);
    expect(root.children.length).toBe(2);
    const frame1 = root.children[0]!.children[0]!;
    const frame2 = root.children[1]!.children[0]!;
    expect(frame1.attrs.get(FACE_ATTR)).toBe('1');
    expect(frame1.attrs.get(FACE_ID_ATTR)).toBe('1');
    expect(frame1.style.left).toBe('0px');
    expect(frame1.style.width).toBe('320px');
    expect(frame1.src).toBe('/_wv2/sounds.image-line.com/');
    expect(frame1.srcdoc).toBe('');
    expect(frame2.attrs.get(FACE_ID_ATTR)).toBe('2');
    expect(frame2.style.left).toBe('400px');
    expect(frame2.style.width).toBe('600px');
    expect(frame2.src).toBe('/_wv2/www.image-line.com/buy');
    expect(frame2.srcdoc).toBe('');

    // Closing controller 2 destroys ONLY controller 2's wrapper & iframe; controller 1 stays untouched at its exact bounds!
    face.handle({ t: 'webview2', id: 2, op: 'close' });
    expect(face.count).toBe(1);
    expect(root.children.length).toBe(1);
    expect(root.children[0]!.children[0]!.attrs.get(FACE_ID_ATTR)).toBe('1');
    expect(root.children[0]!.children[0]!.style.left).toBe('0px');
    expect(root.children[0]!.children[0]!.style.width).toBe('320px');
  });

  it('creates a bare iframe with ZERO synthetic offline card on bounds, queues exec/post until load, and toggles occlusion cleanly', async () => {
    const root = new FakeNode('div');
    const loaded = vi.fn();
    const openExternal = vi.fn();
    const face = new WebView2Face(root as unknown as HTMLElement, {
      scale: () => 1,
      resource: async () => null,
      loaded,
      posted: () => {},
      openExternal,
      log: () => {},
    });

    face.handle({
      t: 'webview2',
      id: 2,
      op: 'bounds',
      left: 0,
      top: 0,
      right: 470,
      bottom: 600,
      originX: 860,
      originY: 230,
    });
    const frame = root.children[0]!.children[0]!;
    expect(frame.style.background).toBe(FACE_BACKGROUND);
    expect(frame.srcdoc).toBe('');
    expect(frame.src).toBe('');
    expect(loaded).not.toHaveBeenCalled();

    // Untruncated handleOp navigates allowlisted online URLs via /_wv2/ and flushes queued exec/post on load
    face.handleOp({ id: 2, op: 'navigate', seq: 0, data: 'https://sounds.cloud.image-line.com/fl-studio?q=abc' });
    expect(frame.src).toBe('/_wv2/sounds.cloud.image-line.com/fl-studio?q=abc');
    face.handleOp({ id: 2, op: 'exec', seq: 7, data: 'window.flHelper.onTokenExchange("tok")' });
    face.handleOp({ id: 2, op: 'post', seq: 0, data: '{"ready":true}' });
    expect(frame.posted.length).toBe(0);
    frame.emit('load');
    expect(loaded).toHaveBeenCalledWith(2);
    expect(frame.posted).toEqual([]);
    expect(await receive(frame.ports[0]!, 2)).toEqual([
      { __wv2: 'post', payload: '{"ready":true}' },
      { __wv2: 'exec', seq: 7, script: 'window.flHelper.onTokenExchange("tok")' },
    ]);

    // Non-allowlisted external http(s):// opens directly in real browser tab with zero custom card
    face.handleOp({ id: 2, op: 'navigate', seq: 0, data: 'https://example.org/docs' });
    expect(openExternal).toHaveBeenCalledWith('https://example.org/docs');

    // Full occlusion hides iframe via valid CSS inset(100%) + visibility/pointer-events (never Chrome-rejected path(evenodd, ""))
    face.handle({ t: 'webview2', id: 2, op: 'front', rects: [800, 200, 1400, 900] });
    expect(frame.style.clipPath).toBe(FULLY_OCCLUDED_CLIP);
    expect(frame.style.visibility).toBe('hidden');
    expect(frame.style.pointerEvents).toBe('none');

    // Partial occlusion (e.g. menu or tooltip) keeps iframe visible with valid cutout path
    face.handle({ t: 'webview2', id: 2, op: 'front', rects: [860, 230, 960, 330] });
    expect(frame.style.clipPath).toContain('path(evenodd, "M');
    expect(frame.style.visibility).toBe('');
    expect(frame.style.pointerEvents).toBe('auto');

    // Uncovering restores full unclipped interactive visibility
    face.handle({ t: 'webview2', id: 2, op: 'front', rects: [] });
    expect(frame.style.clipPath).toBe('');
    expect(frame.style.visibility).toBe('');
    expect(frame.style.pointerEvents).toBe('auto');
  });

  it('keeps the offline page free of CSP-blocked styles in both srcdoc and adopted sheets (Issues #1419 and #1667)', async () => {
    const html = [
      '<!DOCTYPE html>',
      '<html>',
      '<head>',
      '    <style type="text/css">',
      '        @font-face {',
      "            font-family: 'gilroy';",
      "            src: url(data:font/truetype;charset=utf-8;base64,AAAA) format('truetype');",
      '        }',
      '        body { color: #cdcdcd; }',
      '    </style>',
      '</head>',
      '<body>',
      '    <svg version="1.1" xmlns="http://www.w3.org/2000/svg" x="0px"',
      '        y="0px" viewBox="0 0 58.1 43.7" style="enable-background:new 0 0 58.1 43.7;" xml:space="preserve">',
      '        <g><path d="M0 0"/></g>',
      '    </svg>',
      '</body>',
      '</html>',
    ].join('\n');
    const root = new FakeNode('div');
    const face = new WebView2Face(root as unknown as HTMLElement, {
      scale: () => 1,
      resource: async (p) =>
        p === 'resources/System/Internet/error-offline.html' ? new TextEncoder().encode(html) : null,
      loaded: () => {},
      posted: () => {},
      openExternal: () => {},
      log: () => {},
    });
    face.handle({
      t: 'webview2',
      id: 2,
      op: 'navigate',
      uri: 'file:///System/Internet/error-offline.html',
      resource: 'resources/System/Internet/error-offline.html',
    });
    const frame = root.children[0]!.children[0]!;
    await vi.waitFor(() => expect(frame.srcdoc).toContain('xml:space="preserve">'));
    expect(frame.srcdoc).not.toMatch(/\sstyle\s*=/i);
    expect(frame.srcdoc).not.toMatch(/<style/i);

    const replaceSync = vi.fn();
    Object.assign(frame.contentWindow, {
      CSSStyleSheet: class {
        replaceSync = replaceSync;
      },
    });
    Object.assign(frame, { contentDocument: { addEventListener: vi.fn(), documentElement: { style: {} } } });
    frame.emit('load');
    expect(replaceSync.mock.calls.map(([css]) => css.trim())).toEqual(['body { color: #cdcdcd; }']);
  });
});

describe('a navigation replaces the page that the queue waited for (Issue A-12)', () => {
  const savedDoc = (globalThis as Record<string, unknown>).document;
  beforeEach(() => {
    (globalThis as Record<string, unknown>).document = { createElement: (tag: string) => new FakeNode(tag) };
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).document = savedDoc;
  });

  const faceWithReplies = (root: FakeNode, replies: unknown[][]): WebView2Face =>
    new WebView2Face(root as unknown as HTMLElement, {
      scale: () => 1,
      resource: async () => null,
      loaded: () => {},
      posted: () => {},
      reply: (id, kind, seq, payload) => {
        replies.push([id, kind, seq, payload]);
      },
      log: () => {},
    });

  it('drops the posts and the executions that waited for an earlier online page, and answers each waiting execution null', async () => {
    const root = new FakeNode('div');
    const replies: unknown[][] = [];
    const face = faceWithReplies(root, replies);
    face.handleOp({ id: 4, op: 'navigate', seq: 0, data: 'https://sounds.image-line.com/a' });
    const frame = root.children[0]!.children[0]!;
    face.handleOp({ id: 4, op: 'post', seq: 0, data: '{"page":"a"}' });
    face.handleOp({ id: 4, op: 'exec', seq: 9, data: 'window.pageA()' });
    expect(replies).toEqual([]);

    face.handleOp({ id: 4, op: 'navigate', seq: 0, data: 'https://www.image-line.com/b' });
    expect(replies).toEqual([[4, 'exec-result', 9, 'null']]);
    expect(frame.src).toBe('/_wv2/www.image-line.com/b');
    frame.emit('load');
    face.handleOp({ id: 4, op: 'post', seq: 0, data: '{"page":"b"}' });
    expect(await receive(frame.ports[0]!, 1)).toEqual([{ __wv2: 'post', payload: '{"page":"b"}' }]);
    expect(replies).toEqual([[4, 'exec-result', 9, 'null']]);
  });

  it('drops the queue of an earlier online page when a bundled page replaces it, so no later online page runs or receives it', async () => {
    const root = new FakeNode('div');
    const replies: unknown[][] = [];
    const face = faceWithReplies(root, replies);
    face.handleOp({ id: 5, op: 'navigate', seq: 0, data: 'https://sounds.image-line.com/a' });
    const frame = root.children[0]!.children[0]!;
    face.handleOp({ id: 5, op: 'post', seq: 0, data: '{"page":"a"}' });
    face.handleOp({ id: 5, op: 'exec', seq: 3, data: 'window.pageA()' });

    face.handle({ t: 'webview2', id: 5, op: 'navigate', uri: 'file:///bundle/page.html', resource: 'page.html' });
    await new Promise((r) => setTimeout(r, 10));
    expect(replies).toEqual([[5, 'exec-result', 3, 'null']]);

    face.handleOp({ id: 5, op: 'navigate', seq: 0, data: 'https://www.image-line.com/b' });
    frame.emit('load');
    face.handleOp({ id: 5, op: 'post', seq: 0, data: '{"page":"b"}' });
    expect(await receive(frame.ports[0]!, 1)).toEqual([{ __wv2: 'post', payload: '{"page":"b"}' }]);
    expect(replies).toEqual([[5, 'exec-result', 3, 'null']]);
  });

  it('drops a post that arrived while the bundled page was being read, so no later online page receives it', async () => {
    const root = new FakeNode('div');
    let release: (bytes: null) => void = () => {};
    const gate = new Promise<null>((r) => {
      release = r;
    });
    const face = new WebView2Face(root as unknown as HTMLElement, {
      scale: () => 1,
      resource: () => gate,
      loaded: () => {},
      posted: () => {},
      log: () => {},
    });
    face.handleOp({ id: 6, op: 'navigate', seq: 0, data: 'https://sounds.image-line.com/a' });
    const frame = root.children[0]!.children[0]!;
    face.handle({ t: 'webview2', id: 6, op: 'navigate', uri: 'file:///bundle/page.html', resource: 'page.html' });
    face.handleOp({ id: 6, op: 'post', seq: 0, data: '{"late":true}' });
    release(null);
    await new Promise((r) => setTimeout(r, 10));
    frame.emit('load');
    face.handleOp({ id: 6, op: 'navigate', seq: 0, data: 'https://www.image-line.com/b' });
    frame.emit('load');
    face.handleOp({ id: 6, op: 'post', seq: 0, data: '{"after":true}' });
    expect(await receive(frame.ports[0]!, 1)).toEqual([{ __wv2: 'post', payload: '{"after":true}' }]);
  });
});

describe('an online page is an opaque-origin frame (Issue A-01)', () => {
  const saved = {
    document: (globalThis as Record<string, unknown>).document,
    window: (globalThis as Record<string, unknown>).window,
  };
  let frameListeners: ((ev: unknown) => void)[] = [];
  beforeEach(() => {
    frameListeners = [];
    (globalThis as Record<string, unknown>).document = { createElement: (tag: string) => new FakeNode(tag) };
    (globalThis as Record<string, unknown>).window = {
      location: { origin: 'https://app.example' },
      addEventListener: (_type: string, fn: (ev: unknown) => void) => {
        frameListeners.push(fn);
      },
      removeEventListener: () => {},
    };
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).document = saved.document;
    (globalThis as Record<string, unknown>).window = saved.window;
  });

  const faceFor = (root: FakeNode, posted: (json: string) => void = () => {}): WebView2Face =>
    new WebView2Face(root as unknown as HTMLElement, {
      scale: () => 1,
      resource: async () => null,
      loaded: () => {},
      posted,
      log: () => {},
    });

  it('sandboxes an online page without allow-same-origin, and gives a bundled page no sandbox', async () => {
    const root = new FakeNode('div');
    const face = faceFor(root);
    face.handleOp({ id: 8, op: 'navigate', seq: 0, data: 'https://www.image-line.com/b' });
    const frame = root.children[0]!.children[0]!;
    const sandbox = frame.attrs.get('sandbox') ?? '';
    expect(sandbox.split(' ')).toEqual(['allow-scripts', 'allow-forms', 'allow-popups']);
    expect(sandbox).not.toContain('allow-same-origin');
    expect(sandbox).not.toContain('allow-top-navigation');
    expect(frame.src).toMatch(/^\/_wv2\//);

    frame.emit('load');
    face.handle({ t: 'webview2', id: 8, op: 'navigate', uri: 'file:///bundle/page.html', resource: 'page.html' });
    await new Promise((r) => setTimeout(r, 10));
    expect(frame.attrs.has('sandbox')).toBe(false);
    expect(frame.srcdoc).not.toBe('');
  });

  it('takes a message of an online page only from its own frame, and only when the origin is opaque', () => {
    const root = new FakeNode('div');
    const posted: string[] = [];
    const face = faceFor(root, (json) => posted.push(json));
    face.handleOp({ id: 9, op: 'navigate', seq: 0, data: 'https://www.image-line.com/a' });
    const frame = root.children[0]!.children[0]!;
    frame.emit('load');
    const deliver = (ev: unknown): void => {
      for (const fn of frameListeners) fn(ev);
    };
    deliver({ origin: 'null', source: {}, data: { __wv2: 'message', payload: '{"from":"stranger"}' } });
    deliver({
      origin: 'https://app.example',
      source: frame.contentWindow,
      data: { __wv2: 'message', payload: '{"from":"app"}' },
    });
    deliver({ origin: 'null', source: frame.contentWindow, data: { __wv2: 'message', payload: '{"from":"page"}' } });
    expect(posted).toEqual(['{"from":"page"}']);
    face.close(9);
  });

  it('opens a link to another site, but never a link to the app origin (its /_wv2/ path would run as the app)', () => {
    const root = new FakeNode('div');
    const opened: string[] = [];
    const face = new WebView2Face(root as unknown as HTMLElement, {
      scale: () => 1,
      resource: async () => null,
      loaded: () => {},
      posted: () => {},
      log: () => {},
      openExternal: (url) => opened.push(url),
    });
    face.handleOp({ id: 12, op: 'navigate', seq: 0, data: 'https://www.image-line.com/a' });
    const frame = root.children[0]!.children[0]!;
    frame.emit('load');
    const deliver = (ev: unknown): void => {
      for (const fn of frameListeners) fn(ev);
    };
    deliver({
      origin: 'null',
      source: frame.contentWindow,
      data: { __wv2: 'new-window', url: 'https://app.example/_wv2/www.image-line.com/x' },
    });
    deliver({
      origin: 'null',
      source: frame.contentWindow,
      data: { __wv2: 'new-window', url: 'https://www.image-line.com/x' },
    });
    expect(opened).toEqual(['https://www.image-line.com/x']);
    face.close(12);
  });

  it('sends the messages of a new online page through the port that its own document took, not the earlier one', async () => {
    const root = new FakeNode('div');
    const face = faceFor(root);
    face.handleOp({ id: 10, op: 'navigate', seq: 0, data: 'https://www.image-line.com/a' });
    const frame = root.children[0]!.children[0]!;
    frame.emit('load');
    face.handleOp({ id: 10, op: 'navigate', seq: 0, data: 'https://www.image-line.com/b' });
    face.handleOp({ id: 10, op: 'post', seq: 0, data: '{"to":"b"}' });
    frame.emit('load');
    expect(frame.ports.length).toBe(2);
    expect(frame.posted).toEqual([]);
    expect(await receive(frame.ports[1]!, 1)).toEqual([{ __wv2: 'post', payload: '{"to":"b"}' }]);
  });
});

describe('the part of the face that the windows over it do not cover (Issue #1376)', () => {
  const face = { left: 0, top: 0, right: 100, bottom: 80 };
  const area = (boxes: { left: number; top: number; right: number; bottom: number }[]): number =>
    boxes.reduce((s, b) => s + (b.right - b.left) * (b.bottom - b.top), 0);

  it('is the whole face when no window is over it', () => {
    expect(subtractBoxes(face, [])).toEqual([face]);
    expect(faceClipPath(face, [])).toBe('');
  });

  it('is the face minus a window that is in the middle: disjoint parts with the area of the rest', () => {
    const over = [{ left: 30, top: 20, right: 60, bottom: 50 }];
    const parts = subtractBoxes(face, over);
    expect(area(parts)).toBe(100 * 80 - 30 * 30);
    for (const p of parts) expect(p.right > p.left && p.bottom > p.top).toBe(true);
    expect(faceClipPath(face, over)).toBe(
      'path(evenodd, "M0 0H100V20H0Z M0 50H100V80H0Z M0 20H30V50H0Z M60 20H100V50H60Z")',
    );
  });

  it('subtracts overlapping windows once each, and a window that does not meet the face changes nothing', () => {
    const over = [
      { left: -10, top: -10, right: 50, bottom: 40 },
      { left: 40, top: 30, right: 120, bottom: 100 },
      { left: 200, top: 0, right: 300, bottom: 80 },
    ];
    const parts = subtractBoxes(face, over);
    const covered = (x: number, y: number): boolean =>
      over.some((o) => x >= o.left && x < o.right && y >= o.top && y < o.bottom);
    for (let x = 0; x < 100; x += 1)
      for (let y = 0; y < 80; y += 1) {
        const inside = parts.filter((p) => x >= p.left && x < p.right && y >= p.top && y < p.bottom).length;
        expect(inside).toBe(covered(x + 0.5, y + 0.5) ? 0 : 1);
      }
  });

  it('returns valid inset(100%) when a window covers the whole face (never invalid empty path)', () => {
    expect(subtractBoxes(face, [{ left: -5, top: -5, right: 200, bottom: 200 }])).toEqual([]);
    expect(faceClipPath(face, [{ left: -5, top: -5, right: 200, bottom: 200 }])).toBe(FULLY_OCCLUDED_CLIP);
  });
});
