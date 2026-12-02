import { Script } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  WV2_BRIDGE_PATH,
  handleNetRelay,
  handleWv2BridgeScript,
  handleWv2Proxy,
  isAllowedUpstreamHost,
  parseWv2ProxyPath,
  rewriteWv2Css,
  rewriteWv2Html,
  toWv2ProxyUrl,
  validateUpstreamUrl,
} from '../../shared/net-proxy.ts';

describe('net-proxy allowlist and SSRF protection', () => {
  it('allows Image-Line, FL Cloud, ProducerCloud, and Google Fonts hosts only', () => {
    expect(isAllowedUpstreamHost('sounds.cloud.image-line.com')).toBe(true);
    expect(isAllowedUpstreamHost('support.image-line.com')).toBe(true);
    expect(isAllowedUpstreamHost('www.image-line.com')).toBe(true);
    expect(isAllowedUpstreamHost('gopher-fls.image-line.com')).toBe(true);
    expect(isAllowedUpstreamHost('cdn.producercloud-secure.b-cdn.net')).toBe(true);
    expect(isAllowedUpstreamHost('fonts.gstatic.com')).toBe(true);
  });

  it('blocks IPs, localhost, credentials, non-standard ports, and suffix spoofing', () => {
    for (const bad of [
      '169.254.169.254',
      '127.0.0.1',
      'localhost',
      'evil-image-line.com',
      'image-line.com.evil.org',
      'image-line.com.',
      '[::1]',
      'internal.local',
    ]) {
      expect(isAllowedUpstreamHost(bad), bad).toBe(false);
    }
    expect(validateUpstreamUrl('https://user:pass@support.image-line.com/api')).toBeNull();
    expect(validateUpstreamUrl('https://support.image-line.com:8443/api')).toBeNull();
    expect(validateUpstreamUrl('file:///etc/passwd')).toBeNull();
    expect(validateUpstreamUrl('javascript:alert(1)')).toBeNull();
    expect(validateUpstreamUrl('https://169.254.169.254/latest/meta-data')).toBeNull();
  });

  it('round-trips allowlisted URLs through /_wv2/<host>/<path>', () => {
    const proxied = toWv2ProxyUrl('https://sounds.cloud.image-line.com/fl-studio?q=abc#top');
    expect(proxied).toBe('/_wv2/sounds.cloud.image-line.com/fl-studio?q=abc#top');
    const parsed = parseWv2ProxyPath('/_wv2/sounds.cloud.image-line.com/fl-studio', '?q=abc');
    expect(parsed?.host).toBe('sounds.cloud.image-line.com');
    expect(parsed?.url.toString()).toBe('https://sounds.cloud.image-line.com/fl-studio?q=abc');
    expect(toWv2ProxyUrl('https://evil.example/x')).toBeNull();
    expect(parseWv2ProxyPath('/_wv2/169.254.169.254/latest', '')).toBeNull();
  });
});

describe('POST /_net WinINet HTTP relay', () => {
  it('relays allowlisted HTTPS requests with real status, headers, and binary body', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const hdrs = new Headers(init?.headers);
      expect(hdrs.get('authorization')).toBe('Bearer tok123');
      expect(hdrs.get('cf-connecting-ip')).toBeNull();
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        statusText: 'OK',
        headers: { 'Content-Type': 'application/json', 'X-Custom': 'yes' },
      });
    });
    const req = new Request('https://app.example/_net', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://app.example', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({
        method: 'GET',
        url: 'https://support.image-line.com/action/api/fl-cloud-state',
        headers: { Authorization: 'Bearer tok123', 'CF-Connecting-IP': '1.2.3.4' },
      }),
    });
    const res = await handleNetRelay(req, fetcher);
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Net-Status')).toBe('200');
    expect(res.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
    const decodedHdrs = JSON.parse(atob(res.headers.get('X-Net-Headers') ?? '')) as [string, string][];
    expect(decodedHdrs.some(([k, v]) => k.toLowerCase() === 'x-custom' && v === 'yes')).toBe(true);
  });

  it('rejects non-POST, cross-origin, disallowed host, and redirect to disallowed host (SSRF)', async () => {
    const getRes = await handleNetRelay(new Request('https://app.example/_net', { method: 'GET' }));
    expect(getRes.status).toBe(405);

    const crossRes = await handleNetRelay(
      new Request('https://app.example/_net', {
        method: 'POST',
        headers: { Origin: 'https://evil.example' },
        body: '{}',
      }),
    );
    expect(crossRes.status).toBe(403);

    const ssrfRes = await handleNetRelay(
      new Request('https://app.example/_net', {
        method: 'POST',
        body: JSON.stringify({ method: 'GET', url: 'http://169.254.169.254/latest/meta-data' }),
      }),
    );
    expect(ssrfRes.status).toBe(403);

    const redirFetcher = vi.fn(
      async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/steal' } }),
    );
    const redirRes = await handleNetRelay(
      new Request('https://app.example/_net', {
        method: 'POST',
        body: JSON.stringify({ method: 'GET', url: 'https://support.image-line.com/redirect/me' }),
      }),
      redirFetcher,
    );
    expect(redirRes.status).toBe(200);
    expect(redirRes.headers.get('X-Net-Status')).toBe('0');
    expect(redirRes.headers.get('X-Net-Error-Code')).toBe('-2');

    const failFetcher = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    });
    const failRes = await handleNetRelay(
      new Request('https://app.example/_net', {
        method: 'POST',
        body: JSON.stringify({ method: 'GET', url: 'https://streamer.image-line.com/stream/download' }),
      }),
      failFetcher,
    );
    expect(failRes.status).toBe(200);
    expect(failRes.headers.get('X-Net-Status')).toBe('0');
    expect(failRes.headers.get('X-Net-Error-Code')).toBe('-1');
  });
});

describe('same-origin /_wv2/ reverse proxy and bridge', () => {
  it('rewrites HTML URLs, injects /_wv2-bridge.js, strips X-Frame-Options/CF cookies, and preserves COEP+CORP', async () => {
    let seenCookie: string | null = null;
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenCookie = new Headers(init?.headers).get('cookie');
      return new Response(
        '<!doctype html><html><head><link rel="stylesheet" href="/app.css"></head><body><a href="https://www.image-line.com/fl-studio/buy-now/">Buy</a><img src="/logo.png"></body></html>',
        {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'X-Frame-Options': 'DENY',
            'Content-Security-Policy': "frame-ancestors 'none'",
            'Set-Cookie': 'sid=abc; Domain=.image-line.com; Path=/; HttpOnly',
          },
        },
      );
    });
    const req = new Request('https://app.example/_wv2/sounds.cloud.image-line.com/fl-studio', {
      headers: { Cookie: 'CF_Authorization=secret.jwt.token; sid=abc' },
    });
    const res = await handleWv2Proxy(req, fetcher);
    expect(res.status).toBe(200);
    expect(seenCookie).toBe('sid=abc');
    expect(res.headers.get('X-Frame-Options')).toBeNull();
    expect(res.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
    expect(res.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
    expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'self'");
    const html = await res.text();
    expect(html).toContain(`<script src="${WV2_BRIDGE_PATH}" data-wv2-host="sounds.cloud.image-line.com"></script>`);
    expect(html).toContain('href="/_wv2/sounds.cloud.image-line.com/app.css"');
    expect(html).toContain('href="/_wv2/www.image-line.com/fl-studio/buy-now/"');
    expect(html).toContain('src="/_wv2/sounds.cloud.image-line.com/logo.png"');
  });

  it('rewrites CSS url(...) references cleanly and serves bridge script with isolation headers', async () => {
    expect(
      rewriteWv2Css(
        'body{background:url("/bg.png");font:url(https://fonts.gstatic.com/a.woff2);x:url(data:image/png;base64,AA)}',
        'sounds.cloud.image-line.com',
      ),
    ).toBe(
      'body{background:url("/_wv2/sounds.cloud.image-line.com/bg.png");font:url(/_wv2/fonts.gstatic.com/a.woff2);x:url(data:image/png;base64,AA)}',
    );
    expect(rewriteWv2Html('<p>plain</p>', 'www.image-line.com')).toContain(`src="${WV2_BRIDGE_PATH}"`);
    const bridgeRes = handleWv2BridgeScript();
    expect(bridgeRes.status).toBe(200);
    expect(bridgeRes.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
    const bridgeJs = await bridgeRes.text();
    expect(bridgeJs).toContain('window.chrome.webview');
    expect(bridgeJs).toContain('TURBOPACK_CHUNK_BASE_PATH');
    expect(bridgeJs).toContain('history.replaceState');
  });

  it('rewrites Next.js __NEXT_DATA__ assetPrefix, inline <style> urls, srcset, inline style attrs, and ignores quotes inside <script>', () => {
    const html = [
      '<!doctype html><html><head>',
      '<style>@font-face{src:url(https://www.image-line.com/static/Open_Sans.woff2)}</style>',
      "<script>// don't break HTML scanner with unmatched quote</script>",
      '</head><body>',
      '<img src="/static/a.png" srcset="https://cdn.assets.cloud.image-line.com/1x.png 1x, /2x.png 2x">',
      '<div style="--img: url(https://cdn.encoder.cloud.image-line.com/x.jpg)"></div>',
      '<script id="__NEXT_DATA__" type="application/json">{"page":"/fl-studio","assetPrefix":"https://cdn.assets.cloud.image-line.com"}</script>',
      '</body></html>',
    ].join('');
    const out = rewriteWv2Html(html, 'sounds.cloud.image-line.com');
    expect(out).toContain(
      `<script src="${WV2_BRIDGE_PATH}" data-wv2-host="sounds.cloud.image-line.com" data-wv2-asset-prefix="/_wv2/cdn.assets.cloud.image-line.com"></script>`,
    );
    expect(out).toContain('url(/_wv2/www.image-line.com/static/Open_Sans.woff2)');
    expect(out).toContain('src="/_wv2/sounds.cloud.image-line.com/static/a.png"');
    expect(out).toContain(
      'srcset="/_wv2/cdn.assets.cloud.image-line.com/1x.png 1x, /_wv2/sounds.cloud.image-line.com/2x.png 2x"',
    );
    expect(out).toContain('style="--img: url(/_wv2/cdn.encoder.cloud.image-line.com/x.jpg)"');
    expect(out).toContain('"assetPrefix":"/_wv2/cdn.assets.cloud.image-line.com"');
  });

  it('strips non-allowlisted external tracker scripts/links/pixels while preserving external <a> links and short-circuiting them in the bridge', async () => {
    const html = [
      '<!doctype html><html><head>',
      '<link rel="preconnect" href="https://www.googletagmanager.com">',
      '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">',
      '<script src="https://www.googletagmanager.com/gtag/js?id=G-123" async></script>',
      '<script src="https://static.hotjar.com/c/hotjar-123.js"></script>',
      '<script src="https://cdn.assets.cloud.image-line.com/app.js"></script>',
      '</head><body>',
      '<img src="https://tracker.example/pixel.gif" alt="t">',
      '<a href="https://external.example/docs" target="_blank">Docs</a>',
      '</body></html>',
    ].join('');
    const out = rewriteWv2Html(html, 'sounds.cloud.image-line.com');
    expect(out).not.toContain('googletagmanager.com');
    expect(out).not.toContain('hotjar.com');
    expect(out).not.toContain('tracker.example');
    expect(out).toContain('href="/_wv2/fonts.googleapis.com/css2?family=Inter"');
    expect(out).toContain('src="/_wv2/cdn.assets.cloud.image-line.com/app.js"');
    expect(out).toContain('href="https://external.example/docs"');

    expect(rewriteWv2Css('a{background:url(https://tracker.example/bg.png)}', 'sounds.cloud.image-line.com')).toBe(
      'a{background:url(data:,)}',
    );

    const bridgeJs = await handleWv2BridgeScript().text();
    expect(bridgeJs).toContain('isDisallowedExternal');
    expect(bridgeJs).toContain('navigator.sendBeacon');
    expect(bridgeJs).toContain('status: 204');
  });

  it('rewrites imagesrcset, commas inside srcset URLs, unclosed CSS url(...), and CSS image-set(...) strings, and ships valid bridge JS', async () => {
    const bfUrl =
      'https://cdn.encoder.cloud.image-line.com/image/https%3A%2F%2Fcdn.labels.cloud.image-line.com%2Fdynamic-objects%2Fflc-sounds%2Fb8b6cf13-b76f-4539-b7b7-a3e0c6543173-BF_FLC_Sale.png?f=webp&w=0&h=0&q=100';
    const bfProxied =
      '/_wv2/cdn.encoder.cloud.image-line.com/image/https%3A%2F%2Fcdn.labels.cloud.image-line.com%2Fdynamic-objects%2Fflc-sounds%2Fb8b6cf13-b76f-4539-b7b7-a3e0c6543173-BF_FLC_Sale.png?f=webp&w=0&h=0&q=100';

    // Unclosed url(...) emitted by FL Cloud GenericBanner React style={{ backgroundImage: "url(".concat(...) }}
    expect(rewriteWv2Css(`url(${bfUrl}`, 'sounds.cloud.image-line.com')).toBe(`url(${bfProxied}`);

    // CSS image-set() and -webkit-image-set() bare quoted strings + disallowed external neutralization
    expect(
      rewriteWv2Css(
        `background-image:-webkit-image-set("${bfUrl}" 1x, "/hi.webp" 2x);background-image:image-set("https://tracker.example/ad.png" 1x, url("${bfUrl}") 2x type("image/webp"))`,
        'sounds.cloud.image-line.com',
      ),
    ).toBe(
      `background-image:-webkit-image-set("${bfProxied}" 1x, "/_wv2/sounds.cloud.image-line.com/hi.webp" 2x);background-image:image-set("data:," 1x, url("${bfProxied}") 2x type("image/webp"))`,
    );

    // HTML <link rel="preload" imagesrcset="..."> + comma inside srcset URL + inline image-set style
    const html = [
      '<!doctype html><html><head>',
      '<link rel="preload" as="image" imagesrcset="/poster-768.webp 768w, https://cdn.assets.cloud.image-line.com/p,1600.webp 1600w, https://tracker.example/bad.webp 2000w">',
      '</head><body>',
      '<div style="background-image: image-set(\'/card.webp\' 1x)"></div>',
      '</body></html>',
    ].join('');
    const out = rewriteWv2Html(html, 'www.image-line.com');
    expect(out).toContain(
      'imagesrcset="/_wv2/www.image-line.com/poster-768.webp 768w, /_wv2/cdn.assets.cloud.image-line.com/p,1600.webp 1600w"',
    );
    expect(out).not.toContain('tracker.example');
    expect(out).toContain('style="background-image: image-set(\'/_wv2/www.image-line.com/card.webp\' 1x)"');

    // Bridge script parses cleanly and covers style Proxy, imageSrcset, CSSStyleSheet, setAttributeNS, and innerHTML
    const bridgeJs = await handleWv2BridgeScript().text();
    expect(() => new Script(bridgeJs)).not.toThrow();
    expect(bridgeJs).toContain('patchStyleAccessor');
    expect(bridgeJs).toContain('new Proxy(raw');
    expect(bridgeJs).toContain("'imageSrcset'");
    expect(bridgeJs).toContain('setAttributeNS');
    expect(bridgeJs).toContain('CSSStyleSheet.prototype.insertRule');
    expect(bridgeJs).toContain('CSSStyleSheet.prototype.replaceSync');
    expect(bridgeJs).toContain('sanitizeHtmlFragment');
    expect(bridgeJs).toContain('insertAdjacentHTML');
  });

  it('resolves Promise.resolve(chrome.webview.hostObjects.script_handler) without thenable deadlock and forwards property sets as host-set', async () => {
    const bridgeJs = await handleWv2BridgeScript().text();
    const posted: unknown[] = [];
    const sandboxWindow: Record<string, unknown> = {
      location: {
        origin: 'https://app.example',
        href: 'https://app.example/_wv2/sounds.cloud.image-line.com/fl-studio',
        pathname: '/_wv2/sounds.cloud.image-line.com/fl-studio',
        search: '',
        hash: '',
      },
      parent: {
        postMessage: (msg: unknown) => {
          posted.push(msg);
        },
      },
      addEventListener: () => undefined,
      history: { pushState: () => undefined, replaceState: () => undefined },
      fetch: async () => new Response(''),
    };
    const noopProto = { prototype: {} };
    const ctx: Record<string, unknown> = {
      window: sandboxWindow,
      self: sandboxWindow,
      document: {
        currentScript: { getAttribute: () => 'sounds.cloud.image-line.com' },
        addEventListener: () => undefined,
        createElement: () => ({}),
      },
      navigator: {},
      location: sandboxWindow.location,
      Element: noopProto,
      HTMLElement: noopProto,
      SVGElement: noopProto,
      HTMLImageElement: noopProto,
      HTMLSourceElement: noopProto,
      HTMLLinkElement: noopProto,
      HTMLScriptElement: noopProto,
      HTMLAnchorElement: noopProto,
      HTMLIFrameElement: noopProto,
      CSSStyleSheet: noopProto,
      XMLHttpRequest: noopProto,
      MutationObserver: class {
        observe(): void {}
      },
      URL,
      Request,
      Response,
      Headers,
      Proxy,
      Promise,
      Object,
      Array,
      String,
      JSON,
      RegExp,
      Math,
    };
    const vm = await import('node:vm');
    vm.runInNewContext(bridgeJs, ctx);
    const webview = (sandboxWindow.chrome as { webview: { hostObjects: Record<string, Record<string, unknown>> } })
      .webview;
    const handler = await new Promise<Record<string, unknown>>((resolve) =>
      resolve(webview.hostObjects.script_handler!),
    );
    expect(handler.then).toBeUndefined();
    handler.playbackLoop = true;
    handler.startPlayback = '/_wv2/cdn.producercloud-secure.b-cdn.net/s/kick.ogg,temporary,120,0';
    await (handler.ping as (arg: string) => Promise<unknown>)('hello');
    expect(posted).toEqual([
      { __wv2: 'host-set', host: 'script_handler', prop: 'playbackLoop', value: true },
      {
        __wv2: 'host-set',
        host: 'script_handler',
        prop: 'startPlayback',
        value: 'https://cdn.producercloud-secure.b-cdn.net/s/kick.ogg,temporary,120,0',
      },
      {
        __wv2: 'message',
        payload: JSON.stringify({ hostObject: 'script_handler', method: 'ping', args: ['hello'] }),
      },
    ]);
  });
});
