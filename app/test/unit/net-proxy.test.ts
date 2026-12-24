import { Script } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NET_MAX_RESP_BYTES,
  WV2_BRIDGE_PATH,
  WV2_HOST_COOKIE,
  WV2_MAX_REWRITE_BYTES,
  handleNetRelay,
  handleWv2BridgeScript,
  handleWv2Proxy,
  isAllowedUpstreamHost,
  maybeRedirectEscapedWv2Iframe,
  parseWv2ProxyPath,
  rewriteRefreshValue,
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

  const relayRequest = (payload: Record<string, unknown>): Request =>
    new Request('https://app.example/_net', { method: 'POST', body: JSON.stringify(payload) });

  it('refuses plaintext http and non-443 ports for allowlisted hosts without contacting upstream', async () => {
    expect(validateUpstreamUrl('http://support.image-line.com/api')).toBeNull();
    expect(validateUpstreamUrl('https://support.image-line.com:80/api')).toBeNull();
    expect(validateUpstreamUrl('https://support.image-line.com:443/api')).not.toBeNull();

    const fetcher = vi.fn(async () => new Response('ok'));
    for (const url of ['http://support.image-line.com/api', 'https://support.image-line.com:80/api']) {
      const res = await handleNetRelay(relayRequest({ method: 'GET', url }), fetcher);
      expect(res.status, url).toBe(403);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('blocks HTTPS to HTTP downgrade and port 80 on a redirect hop', async () => {
    for (const location of ['http://support.image-line.com/plain', 'https://support.image-line.com:80/plain']) {
      const fetcher = vi.fn(async () => new Response(null, { status: 302, headers: { Location: location } }));
      const res = await handleNetRelay(
        relayRequest({ method: 'GET', url: 'https://support.image-line.com/secure' }),
        fetcher,
      );
      expect(res.headers.get('X-Net-Status'), location).toBe('0');
      expect(res.headers.get('X-Net-Error-Code'), location).toBe('-2');
      expect(fetcher, location).toHaveBeenCalledTimes(1);
    }
  });

  it('strips Authorization and Cookie on a cross-origin redirect and keeps them on a same-origin redirect', async () => {
    const credentials = { Authorization: 'Bearer tok123', Cookie: 'sid=abc' };
    for (const [location, crossOrigin] of [
      ['https://www.image-line.com/landing', true],
      ['/same-origin-next', false],
    ] as const) {
      const sent: Headers[] = [];
      const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        sent.push(new Headers(init?.headers));
        return sent.length === 1
          ? new Response(null, { status: 302, headers: { Location: location } })
          : new Response(new Uint8Array([7]), { status: 200 });
      });
      const res = await handleNetRelay(
        relayRequest({ method: 'GET', url: 'https://support.image-line.com/redirect/me', headers: credentials }),
        fetcher,
      );
      expect(res.headers.get('X-Net-Status'), location).toBe('200');
      expect(sent[0]!.get('authorization')).toBe('Bearer tok123');
      expect(sent[0]!.get('cookie')).toBe('sid=abc');
      expect(sent[1]!.get('authorization'), location).toBe(crossOrigin ? null : 'Bearer tok123');
      expect(sent[1]!.get('cookie'), location).toBe(crossOrigin ? null : 'sid=abc');
    }
  });

  it('rejects a declared Content-Length over the cap and cancels the upstream body without reading it', async () => {
    let cancelled = false;
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (++pulls > 4) return controller.close();
        controller.enqueue(new Uint8Array(1));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetcher = vi.fn(
      async () => new Response(body, { status: 200, headers: { 'Content-Length': String(NET_MAX_RESP_BYTES + 1) } }),
    );
    const res = await handleNetRelay(
      relayRequest({ method: 'GET', url: 'https://support.image-line.com/big' }),
      fetcher,
    );
    expect(res.headers.get('X-Net-Status')).toBe('0');
    expect(res.headers.get('X-Net-Error-Code')).toBe('-1');
    expect(cancelled).toBe(true);
  });

  it('cancels a streamed upstream response once it passes the cap instead of buffering it whole', async () => {
    const chunk = new Uint8Array(8 * 1024 * 1024);
    let pulls = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (++pulls > 16) return controller.close();
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetcher = vi.fn(async () => new Response(body, { status: 200 }));
    const res = await handleNetRelay(
      relayRequest({ method: 'GET', url: 'https://support.image-line.com/endless' }),
      fetcher,
    );
    expect(res.headers.get('X-Net-Status')).toBe('0');
    expect(res.headers.get('X-Net-Error-Code')).toBe('-1');
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(16);
  });

  it('relays a streamed response of exactly the cap', async () => {
    const fetcher = vi.fn(async () => new Response(new Uint8Array(NET_MAX_RESP_BYTES), { status: 200 }));
    const res = await handleNetRelay(
      relayRequest({ method: 'GET', url: 'https://support.image-line.com/exact' }),
      fetcher,
    );
    expect(res.headers.get('X-Net-Status')).toBe('200');
    const decodedHdrs = JSON.parse(atob(res.headers.get('X-Net-Headers') ?? '')) as [string, string][];
    expect(decodedHdrs).toContainEqual(['content-length', String(NET_MAX_RESP_BYTES)]);
  });

  it('stops reading an oversized request body at the cap and answers 413', async () => {
    const chunk = new Uint8Array(4 * 1024 * 1024);
    let pulls = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (++pulls > 10) return controller.close();
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const req = new Request('https://app.example/_net', { method: 'POST', body, duplex: 'half' } as RequestInit);
    const res = await handleNetRelay(req, vi.fn());
    expect(res.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(10);
  });

  it('relays a multi-chunk upstream body in order with the matching Content-Length', async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2]));
              controller.enqueue(new Uint8Array([3]));
              controller.enqueue(new Uint8Array([4, 5, 6]));
              controller.close();
            },
          }),
          { status: 200 },
        ),
    );
    const res = await handleNetRelay(
      relayRequest({ method: 'GET', url: 'https://support.image-line.com/chunks' }),
      fetcher,
    );
    expect(res.headers.get('X-Net-Status')).toBe('200');
    expect(res.headers.get('Content-Length')).toBe('6');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6]));
  });

  it('decodes a request payload whose multibyte character is split across body chunks', async () => {
    const bytes = new TextEncoder().encode(
      JSON.stringify({ method: 'GET', url: 'https://support.image-line.com/utf', headers: { 'x-note': 'ü' } }),
    );
    const split = bytes.indexOf(0xc3) + 1;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, split));
        controller.enqueue(bytes.slice(split));
        controller.close();
      },
    });
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('ok'));
    const req = new Request('https://app.example/_net', { method: 'POST', body, duplex: 'half' } as RequestInit);
    const res = await handleNetRelay(req, fetcher);
    expect(res.headers.get('X-Net-Status')).toBe('200');
    const sentHeaders = (fetcher.mock.calls[0]![1] as RequestInit).headers as Headers;
    expect(sentHeaders.get('x-note')).toBe('ü');
  });
});

describe('same-origin /_wv2/ reverse proxy and bridge', () => {
  it.each([
    ['https://app.example/_wv2/sounds.flcloud.com/', 'https://sounds.flcloud.com'],
    ['https://outside.example/_wv2/sounds.flcloud.com/', 'https://api.flcloud.com'],
    ['https://app.example/_wv2/outside.example/', 'https://api.flcloud.com'],
  ])('translates the API write origin only from a same-origin, allowlisted referrer (%s)', async (referer, origin) => {
    const body = JSON.stringify({ preview: true });
    const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(url).toBe('https://api.flcloud.com/preview');
      expect(init?.method).toBe('POST');
      expect(headers.get('Origin')).toBe(origin);
      expect(headers.get('Referer')).toBe(`${origin}/`);
      expect(new TextDecoder().decode(init?.body as ArrayBuffer)).toBe(body);
      return Response.json({ success: true });
    });
    const request = new Request('https://app.example/_wv2/api.flcloud.com/preview', {
      method: 'POST',
      headers: { Origin: 'https://app.example', Referer: referer, 'Sec-Fetch-Site': 'same-origin' },
      body,
    });
    expect(await (await handleWv2Proxy(request, fetcher)).json()).toEqual({ success: true });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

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

  it('omits the inline passive helper that would load a script outside the WebView2 proxy', () => {
    const path = '/cdn-cgi/challenge-platform/scripts/jsd/main.js';
    const before = '<script>window.onProductPage = true;</script>';
    const after = `<script>window.helperPath = '${path}';</script>`;
    const helper = `<script>window.__CF$cv$params = {}; loadInChild('${path}?ray=example');</script>`;
    const out = rewriteWv2Html(`<head></head><body>${before}${helper}${after}</body>`, 'www.image-line.com');
    expect(out).toContain(before + after);
    expect(out).not.toContain(helper);
    expect(out).toContain(`src="${WV2_BRIDGE_PATH}"`);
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

  it('rewrites Location and Refresh redirect headers, HTML <meta http-equiv="refresh">, and skips earlier relative /_next/static/ when detecting CDN assetPrefix', async () => {
    const base = new URL('https://sounds.cloud.image-line.com/fl-studio?v=1');
    expect(rewriteRefreshValue('0;url=/fl-studio-grid', base)).toBe(
      '0; url=/_wv2/sounds.cloud.image-line.com/fl-studio-grid',
    );
    expect(rewriteRefreshValue("0; URL='https://www.image-line.com/fl-studio/'", base)).toBe(
      "0; url='/_wv2/www.image-line.com/fl-studio/'",
    );
    expect(rewriteRefreshValue('0;url=fl-studio-grid', base)).toBe(
      '0; url=/_wv2/sounds.cloud.image-line.com/fl-studio-grid',
    );
    expect(rewriteRefreshValue('5', base)).toBe('5; url=/_wv2/sounds.cloud.image-line.com/fl-studio?v=1');
    expect(rewriteRefreshValue('0.5;url=/fl-studio-grid', base)).toBe(
      '0.5; url=/_wv2/sounds.cloud.image-line.com/fl-studio-grid',
    );
    expect(rewriteRefreshValue('abc;url=/fl-studio-grid', base)).toBeNull();
    expect(rewriteRefreshValue('-1;url=/fl-studio-grid', base)).toBeNull();
    expect(rewriteRefreshValue('not-a-delay', base)).toBeNull();
    expect(rewriteRefreshValue('0;url=https://evil.example/steal', base)).toBeNull();
    expect(rewriteRefreshValue('0;url=javascript:alert(1)', base)).toBeNull();
    expect(rewriteRefreshValue('0;url=/_wv2/evil.example/steal', base)).toBeNull();

    // 308 Permanent Redirect with both Location and Refresh headers (matching live sounds.cloud.image-line.com)
    const redirFetcher = vi.fn(
      async () =>
        new Response(null, {
          status: 308,
          headers: {
            Location: '/fl-studio-grid',
            Refresh: '0;url=/fl-studio-grid',
          },
        }),
    );
    const redirRes = await handleWv2Proxy(
      new Request('https://app.example/_wv2/sounds.cloud.image-line.com/fl-studio'),
      redirFetcher,
    );
    expect(redirRes.status).toBe(308);
    expect(redirRes.headers.get('Location')).toBe('/_wv2/sounds.cloud.image-line.com/fl-studio-grid');
    expect(redirRes.headers.get('Refresh')).toBe('0; url=/_wv2/sounds.cloud.image-line.com/fl-studio-grid');

    // Cross-origin disallowed redirect drops both Location and Refresh
    const badRedirFetcher = vi.fn(
      async () =>
        new Response(null, {
          status: 307,
          headers: {
            Location: 'https://evil.example/phish',
            Refresh: '0;url=https://evil.example/phish',
          },
        }),
    );
    const badRedirRes = await handleWv2Proxy(
      new Request('https://app.example/_wv2/sounds.cloud.image-line.com/fl-studio'),
      badRedirFetcher,
    );
    expect(badRedirRes.status).toBe(307);
    expect(badRedirRes.headers.get('Location')).toBeNull();
    expect(badRedirRes.headers.get('Refresh')).toBeNull();

    // HTML <meta http-equiv="refresh"> rewriting + stripping disallowed meta refresh + CDN assetPrefix after relative /_next/static/
    const html = [
      '<!doctype html><html><head>',
      '<meta http-equiv="refresh" content="0;url=/fl-studio-grid?tab=1">',
      '<meta http-equiv="refresh" content="0;url=https://evil.example/bad">',
      '<link rel="preload" href="/_next/static/css/local.css">',
      '<script src="https://cdn.assets.cloud.image-line.com/_next/static/chunks/2idfnptj_xmxc.js"></script>',
      '</head><body></body></html>',
    ].join('');
    const out = rewriteWv2Html(html, 'sounds.cloud.image-line.com', base);
    expect(out).toContain('data-wv2-asset-prefix="/_wv2/cdn.assets.cloud.image-line.com"');
    expect(out).toContain('content="0; url=/_wv2/sounds.cloud.image-line.com/fl-studio-grid?tab=1"');
    expect(out).not.toContain('evil.example');
  });

  it('sets __wv2_host cookie on HTML responses, strips it from upstream Cookie headers, and recovers escaped same-origin iframe navigations in Worker', async () => {
    let upstreamCookie: string | null = null;
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      upstreamCookie = new Headers(init?.headers).get('cookie');
      return new Response('<!doctype html><html><head></head><body>ok</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    });
    const htmlRes = await handleWv2Proxy(
      new Request('https://app.example/_wv2/sounds.cloud.image-line.com/fl-studio', {
        headers: { Cookie: `CF_Authorization=jwt; ${WV2_HOST_COOKIE}=sounds.cloud.image-line.com; sid=ok` },
      }),
      fetcher,
    );
    expect(htmlRes.status).toBe(200);
    expect(upstreamCookie).toBe('sid=ok');
    const setCookies = (htmlRes.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
    expect(
      setCookies.some(
        (c) =>
          c.includes(`${WV2_HOST_COOKIE}=sounds.cloud.image-line.com`) &&
          c.includes('Path=/') &&
          c.includes('HttpOnly') &&
          c.includes('SameSite=Lax') &&
          c.includes('Secure'),
      ),
    ).toBe(true);

    // Escaped iframe navigation to /fl-studio-grid via __wv2_host cookie -> 307 back into /_wv2/<host>/...
    const escapedUrl = new URL('http://127.0.0.1:33847/fl-studio-grid?tab=sounds');
    const escapedReq = new Request(escapedUrl, {
      headers: {
        'Sec-Fetch-Dest': 'iframe',
        'Sec-Fetch-Site': 'same-origin',
        Cookie: `${WV2_HOST_COOKIE}=sounds.cloud.image-line.com`,
      },
    });
    const redir = maybeRedirectEscapedWv2Iframe(escapedReq, escapedUrl);
    expect(redir?.status).toBe(307);
    expect(redir?.headers.get('Location')).toBe('/_wv2/sounds.cloud.image-line.com/fl-studio-grid?tab=sounds');
    expect(redir?.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
    expect(redir?.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
    expect(redir?.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'self'");

    // Same-origin /_wv2/<host>/ Referer takes precedence over cookie for multi-iframe isolation
    const multiReq = new Request('http://127.0.0.1:33847/help', {
      headers: {
        'Sec-Fetch-Dest': 'iframe',
        'Sec-Fetch-Site': 'same-origin',
        Referer: 'http://127.0.0.1:33847/_wv2/gopher-fls.image-line.com/chat',
        Cookie: `${WV2_HOST_COOKIE}=sounds.cloud.image-line.com`,
      },
    });
    const multiRedir = maybeRedirectEscapedWv2Iframe(multiReq, new URL(multiReq.url));
    expect(multiRedir?.headers.get('Location')).toBe('/_wv2/gopher-fls.image-line.com/help');

    // Escaped iframe root '/' and POST form also redirect cleanly via 307
    const rootIframeReq = new Request('http://127.0.0.1:33847/', {
      method: 'POST',
      headers: {
        'Sec-Fetch-Dest': 'iframe',
        'Sec-Fetch-Site': 'same-origin',
        Cookie: `${WV2_HOST_COOKIE}=sounds.cloud.image-line.com`,
      },
    });
    const rootRedir = maybeRedirectEscapedWv2Iframe(rootIframeReq, new URL(rootIframeReq.url));
    expect(rootRedir?.status).toBe(307);
    expect(rootRedir?.headers.get('Location')).toBe('/_wv2/sounds.cloud.image-line.com/');

    // Must NOT hijack top-level documents, cross-site iframes, /static/*, or disallowed cookie hosts
    for (const req of [
      new Request('http://127.0.0.1:33847/fl-studio-grid', {
        headers: {
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Site': 'same-origin',
          Cookie: `${WV2_HOST_COOKIE}=sounds.cloud.image-line.com`,
        },
      }),
      new Request('http://127.0.0.1:33847/fl-studio-grid', {
        headers: {
          'Sec-Fetch-Dest': 'iframe',
          'Sec-Fetch-Site': 'cross-site',
          Cookie: `${WV2_HOST_COOKIE}=sounds.cloud.image-line.com`,
        },
      }),
      new Request('http://127.0.0.1:33847/static/app.js', {
        headers: {
          'Sec-Fetch-Dest': 'iframe',
          'Sec-Fetch-Site': 'same-origin',
          Cookie: `${WV2_HOST_COOKIE}=sounds.cloud.image-line.com`,
        },
      }),
      new Request('http://127.0.0.1:33847/fl-studio-grid', {
        headers: {
          'Sec-Fetch-Dest': 'iframe',
          'Sec-Fetch-Site': 'same-origin',
          Cookie: `${WV2_HOST_COOKIE}=169.254.169.254`,
        },
      }),
      new Request('http://127.0.0.1:33847/fl-studio-grid', {
        headers: {
          'Sec-Fetch-Dest': 'iframe',
          'Sec-Fetch-Site': 'same-origin',
          Cookie: `${WV2_HOST_COOKIE}=evil.example`,
        },
      }),
    ]) {
      expect(maybeRedirectEscapedWv2Iframe(req, new URL(req.url)), req.url).toBeNull();
    }
  });

  it('intercepts client-side navigations in WV2_BRIDGE_SCRIPT via Navigation API, preserves SPA pushState/replaceState, proxies *.image-line.com fetches, and suppresses only post-pagehide teardown TypeErrors', async () => {
    const bridgeJs = await handleWv2BridgeScript().text();
    const navCalls: { op: string; url: string }[] = [];
    const windowListeners = new Map<string, ((ev: unknown) => void)[]>();
    let navigateHandler: ((ev: Record<string, unknown>) => void) | null = null;
    const fetchCalls: string[] = [];
    const fetchOptions: (RequestInit | undefined)[] = [];
    let fetchImpl: (url: string) => Promise<Response> = async (url) => {
      fetchCalls.push(url);
      return new Response('ok', { status: 200 });
    };

    class MockHistory {
      state: unknown = null;
      pushState(_state: unknown, _title: string, url?: string): void {
        if (url && navigateHandler) {
          navigateHandler({
            navigationType: 'push',
            destination: { url: new URL(url, 'https://app.example').href },
            cancelable: true,
            hashChange: false,
            downloadRequest: null,
            formData: null,
            preventDefault: () => {
              throw new Error('SPA pushState must not be prevented');
            },
          });
        }
      }
      replaceState(_state: unknown, _title: string, url?: string): void {
        if (url && navigateHandler) {
          navigateHandler({
            navigationType: 'replace',
            destination: { url: new URL(url, 'https://app.example').href },
            cancelable: true,
            hashChange: false,
            downloadRequest: null,
            formData: null,
            preventDefault: () => {
              throw new Error('SPA replaceState must not be prevented');
            },
          });
        }
      }
    }
    const mockHistory = new MockHistory();
    const docListeners = new Map<string, ((ev: unknown) => void)[]>();
    const sandboxLocation = {
      origin: 'https://app.example',
      href: 'https://app.example/_wv2/sounds.cloud.image-line.com/fl-studio?v=1',
      pathname: '/_wv2/sounds.cloud.image-line.com/fl-studio',
      search: '?v=1',
      hash: '',
      assign: (url: string) => navCalls.push({ op: 'assign', url }),
      replace: (url: string) => navCalls.push({ op: 'replace', url }),
    };
    class MockResponse {
      private readonly fn: () => Promise<unknown>;
      constructor(fn: () => Promise<unknown>) {
        this.fn = fn;
      }
      json(): Promise<unknown> {
        return this.fn();
      }
      text(): Promise<unknown> {
        return this.fn();
      }
      arrayBuffer(): Promise<unknown> {
        return this.fn();
      }
      blob(): Promise<unknown> {
        return this.fn();
      }
      bytes(): Promise<unknown> {
        return this.fn();
      }
      formData(): Promise<unknown> {
        return this.fn();
      }
    }
    class MockReader {
      private readonly fn: () => Promise<unknown>;
      constructor(fn: () => Promise<unknown>) {
        this.fn = fn;
      }
      read(): Promise<unknown> {
        return this.fn();
      }
    }
    const sandboxWindow: Record<string, unknown> = {
      location: sandboxLocation,
      parent: { postMessage: () => undefined },
      History: MockHistory,
      history: mockHistory,
      Response: MockResponse,
      ReadableStreamDefaultReader: MockReader,
      navigation: {
        addEventListener: (type: string, fn: (ev: Record<string, unknown>) => void) => {
          if (type === 'navigate') navigateHandler = fn;
        },
      },
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        const list = windowListeners.get(type) ?? [];
        list.push(fn);
        windowListeners.set(type, list);
      },
      fetch: (input: string | URL | Request, init?: RequestInit) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        fetchOptions.push(init);
        return fetchImpl(u);
      },
    };
    const noopProto = { prototype: {} };
    const elementProto = {
      setAttribute(this: { attrs?: Record<string, string> }, k: string, v: string) {
        this.attrs = this.attrs ?? {};
        this.attrs[k] = v;
      },
    };
    const ctx: Record<string, unknown> = {
      window: sandboxWindow,
      self: sandboxWindow,
      History: MockHistory,
      document: {
        currentScript: {
          getAttribute: (k: string) => (k === 'data-wv2-host' ? 'sounds.cloud.image-line.com' : ''),
        },
        addEventListener: (type: string, fn: (ev: unknown) => void) => {
          const list = docListeners.get(type) ?? [];
          list.push(fn);
          docListeners.set(type, list);
        },
        createElement: () => ({}),
      },
      navigator: {},
      location: sandboxLocation,
      Element: { prototype: elementProto },
      HTMLElement: noopProto,
      SVGElement: noopProto,
      HTMLImageElement: noopProto,
      HTMLSourceElement: noopProto,
      HTMLLinkElement: noopProto,
      HTMLScriptElement: noopProto,
      HTMLAnchorElement: noopProto,
      HTMLIFrameElement: noopProto,
      HTMLFormElement: noopProto,
      CSSStyleSheet: noopProto,
      XMLHttpRequest: noopProto,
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
      TypeError,
      Error,
    };

    const vm = await import('node:vm');
    vm.runInNewContext(bridgeJs, ctx);
    expect(navigateHandler).not.toBeNull();

    // 1. SPA pushState / replaceState must NOT be prevented
    expect(() => mockHistory.pushState({}, '', '/fl-studio-grid')).not.toThrow();
    expect(() => mockHistory.replaceState({}, '', '/fl-studio-grid?sort=new')).not.toThrow();
    expect(navCalls).toEqual([]);

    // 2. Document navigations escaping /_wv2/ (replace, push, reload, cross-origin allowlisted) MUST be intercepted
    const fireNav = (ev: Record<string, unknown>): boolean => {
      let prevented = false;
      navigateHandler!({
        cancelable: true,
        hashChange: false,
        downloadRequest: null,
        formData: null,
        ...ev,
        preventDefault: () => {
          prevented = true;
        },
      });
      return prevented;
    };

    expect(fireNav({ navigationType: 'replace', destination: { url: 'https://app.example/fl-studio-grid' } })).toBe(
      true,
    );
    expect(
      fireNav({ navigationType: 'push', destination: { url: 'https://app.example/fl-studio-grid?q=kick#top' } }),
    ).toBe(true);
    expect(fireNav({ navigationType: 'reload', destination: { url: 'https://app.example/fl-studio?v=1' } })).toBe(true);
    expect(fireNav({ navigationType: 'push', destination: { url: 'https://www.image-line.com/fl-studio/' } })).toBe(
      true,
    );
    expect(navCalls).toEqual([
      { op: 'replace', url: '/_wv2/sounds.cloud.image-line.com/fl-studio-grid' },
      { op: 'assign', url: '/_wv2/sounds.cloud.image-line.com/fl-studio-grid?q=kick#top' },
      { op: 'replace', url: '/_wv2/sounds.cloud.image-line.com/fl-studio?v=1' },
      { op: 'assign', url: '/_wv2/www.image-line.com/fl-studio/' },
    ]);

    // 3. Already-proxied, hash-only, non-cancelable, POST formData, and disallowed cross-origin navigations are left alone
    expect(
      fireNav({
        navigationType: 'push',
        destination: { url: 'https://app.example/_wv2/sounds.cloud.image-line.com/fl-studio-grid' },
      }),
    ).toBe(false);
    expect(
      fireNav({ navigationType: 'push', hashChange: true, destination: { url: 'https://app.example/fl-studio#top' } }),
    ).toBe(false);
    expect(
      fireNav({
        navigationType: 'push',
        cancelable: false,
        destination: { url: 'https://app.example/fl-studio-grid' },
      }),
    ).toBe(false);
    expect(
      fireNav({ navigationType: 'push', formData: {}, destination: { url: 'https://app.example/fl-studio-grid' } }),
    ).toBe(false);
    expect(
      fireNav({
        navigationType: 'push',
        destination: { url: 'blob:https://app.example/11111111-2222-3333-4444-555555555555' },
      }),
    ).toBe(false);
    expect(fireNav({ navigationType: 'push', destination: { url: 'https://evil.example/out' } })).toBe(false);

    // 4. Form submit rewrites root-relative action to /_wv2/<host>/...
    const mockForm = {
      tagName: 'FORM',
      attrs: { action: '/fl-studio-grid' } as Record<string, string>,
      getAttribute(k: string) {
        return this.attrs[k] ?? null;
      },
    };
    for (const fn of docListeners.get('submit') ?? []) fn({ target: mockForm });
    expect(mockForm.attrs.action).toBe('/_wv2/sounds.cloud.image-line.com/fl-studio-grid');

    // 5. All *.image-line.com fetches rewrite to /_wv2/<host>/...
    const patchedFetch = sandboxWindow.fetch as typeof fetch;
    await patchedFetch('https://unleash-edge.cloud.image-line.com/api/frontend');
    await patchedFetch('https://image-line.com/api/time');
    await patchedFetch('https://search.cloud.image-line.com/v2/sounds');
    expect(fetchCalls).toEqual([
      '/_wv2/unleash-edge.cloud.image-line.com/api/frontend',
      '/_wv2/image-line.com/api/time',
      '/_wv2/search.cloud.image-line.com/v2/sounds',
    ]);
    expect(fetchOptions).toEqual([undefined, undefined, undefined]);
    const post = { method: 'POST', body: '{"preview":true}', credentials: 'include' } as const;
    await patchedFetch('https://api.flcloud.com/preview', post);
    expect(fetchCalls.at(-1)).toBe('/_wv2/api.flcloud.com/preview');
    expect(fetchOptions.at(-1)).toEqual({ ...post, referrer: 'https://app.example/_wv2/sounds.cloud.image-line.com/' });

    // 6. Real fetch, Response.json(), and ReadableStreamDefaultReader.read() TypeErrors while alive MUST still reject
    fetchImpl = async () => {
      throw new TypeError('Failed to fetch');
    };
    await expect(patchedFetch('https://search.cloud.image-line.com/v2/sounds')).rejects.toThrow('Failed to fetch');
    const failingResp = new MockResponse(async () => {
      throw new TypeError('Failed to fetch');
    });
    const failingReader = new MockReader(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(failingResp.json()).rejects.toThrow('Failed to fetch');
    await expect(failingReader.read()).rejects.toThrow('Failed to fetch');

    // 7. Teardown TypeErrors after pagehide are suppressed on fetch(), Response body consumers, and stream reader,
    // while non-TypeErrors (AbortError / SyntaxError) still reject
    for (const fn of windowListeners.get('pagehide') ?? []) fn({});
    let settled = false;
    for (const p of [
      patchedFetch('https://search.cloud.image-line.com/v2/sounds'),
      failingResp.json(),
      failingReader.read(),
    ]) {
      void p.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    fetchImpl = async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    };
    await expect(patchedFetch('https://search.cloud.image-line.com/v2/sounds')).rejects.toThrow('aborted');
    const badJsonResp = new MockResponse(async () => {
      throw new SyntaxError('Unexpected token');
    });
    await expect(badJsonResp.json()).rejects.toThrow('Unexpected token');

    // 8. After pageshow, TypeError rejects normally again across fetch, Response body, and stream reader
    for (const fn of windowListeners.get('pageshow') ?? []) fn({});
    fetchImpl = async () => {
      throw new TypeError('Failed to fetch');
    };
    await expect(patchedFetch('https://search.cloud.image-line.com/v2/sounds')).rejects.toThrow('Failed to fetch');
    await expect(failingResp.json()).rejects.toThrow('Failed to fetch');
    await expect(failingReader.read()).rejects.toThrow('Failed to fetch');
  });
});

describe('same-origin /_wv2/ bounded retry', () => {
  const url = 'https://app.example/_wv2/sounds.cloud.image-line.com/fl-studio';
  const upstreamStatus = (status: number) =>
    new Response('upstream', { status, headers: { 'Content-Type': 'text/plain' } });

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['GET', 'HEAD'])(
    'retries a transient 502/503/504 %s after 150 ms and 400 ms, then returns the eventual response',
    async (method) => {
      const fetcher = vi
        .fn()
        .mockResolvedValueOnce(upstreamStatus(503))
        .mockResolvedValueOnce(upstreamStatus(504))
        .mockResolvedValueOnce(new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } }));
      const pending = handleWv2Proxy(new Request(url, { method }), fetcher);
      await vi.advanceTimersByTimeAsync(149);
      expect(fetcher).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetcher).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(399);
      expect(fetcher).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetcher).toHaveBeenCalledTimes(3);
      const res = await pending;
      expect(res.status).toBe(200);
    },
  );

  it('cancels the body of each discarded 5xx response before retrying', async () => {
    const cancel = vi.fn();
    const discarded = new Response(new ReadableStream({ cancel }), { status: 502 });
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(discarded)
      .mockResolvedValueOnce(new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } }));
    const pending = handleWv2Proxy(new Request(url), fetcher);
    await vi.advanceTimersByTimeAsync(150);
    expect((await pending).status).toBe(200);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each(['GET', 'HEAD'])(
    'retries a thrown upstream fetch error for %s, then gives up with a 502 relay error keeping COEP and CORP',
    async (method) => {
      const fetcher = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
      const pending = handleWv2Proxy(new Request(url, { method }), fetcher);
      await vi.advanceTimersByTimeAsync(550);
      const res = await pending;
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(res.status).toBe(502);
      expect(await res.text()).toContain('fetch failed');
      expect(res.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
      expect(res.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
    },
  );

  it.each([502, 503, 504])(
    'passes the final %i through with rewritten headers when every GET attempt fails with a gateway status',
    async (status) => {
      const fetcher = vi.fn(async () => upstreamStatus(status));
      const pending = handleWv2Proxy(new Request(url), fetcher);
      await vi.advanceTimersByTimeAsync(550);
      const res = await pending;
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(res.status).toBe(status);
      expect(await res.text()).toBe('upstream');
      expect(res.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
      expect(res.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
    },
  );

  it('bounds each attempt by a 12 s header deadline and retries the timed-out attempt', async () => {
    const fetcher = vi
      .fn()
      .mockImplementationOnce(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          }),
      )
      .mockResolvedValueOnce(new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } }));
    const pending = handleWv2Proxy(new Request(url), fetcher);
    await vi.advanceTimersByTimeAsync(11999);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1 + 150);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect((await pending).status).toBe(200);
  });

  it('does not cut off a slow body that keeps streaming after the response headers arrive', async () => {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => body.error(new DOMException('aborted', 'AbortError')));
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            body = controller;
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/octet-stream' } },
      );
    });
    const res = await handleWv2Proxy(new Request(url), fetcher);
    await vi.advanceTimersByTimeAsync(13000);
    body.enqueue(new TextEncoder().encode('late'));
    body.close();
    expect(await res.text()).toBe('late');
  });

  it('does not retry after the client aborts the request', async () => {
    const client = new AbortController();
    const fetcher = vi.fn(async () => {
      client.abort();
      throw new TypeError('fetch failed');
    });
    const res = await handleWv2Proxy(new Request(url, { signal: client.signal }), fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(502);
  });

  it('stops without retrying when the client aborts while the upstream response headers are pending', async () => {
    const client = new AbortController();
    const fetcher = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
    );
    const pending = handleWv2Proxy(new Request(url, { signal: client.signal }), fetcher);
    await vi.advanceTimersByTimeAsync(10);
    client.abort();
    const res = await pending;
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(502);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])(
    'makes exactly one attempt for %s and passes a 503 through',
    async (method) => {
      const fetcher = vi.fn(async () => upstreamStatus(503));
      const res = await handleWv2Proxy(new Request(url, { method, body: 'x' }), fetcher);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(503);
    },
  );

  it('makes exactly one attempt for a POST whose fetch throws', async () => {
    const fetcher = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    const res = await handleWv2Proxy(new Request(url, { method: 'POST', body: 'x' }), fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(502);
  });

  it('makes exactly one attempt for a POST answered with a gateway status', async () => {
    const fetcher = vi.fn(async () => upstreamStatus(503));
    const res = await handleWv2Proxy(new Request(url, { method: 'POST', body: 'x' }), fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(503);
  });

  it.each([404, 500])('does not retry a GET answered with %i', async (status) => {
    const fetcher = vi.fn(async () => upstreamStatus(status));
    const res = await handleWv2Proxy(new Request(url), fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(status);
  });
});

describe('same-origin /_wv2/ trust boundary (ADR-012 Stage 1: WEB-09, DLV-11)', () => {
  const url = 'https://app.example/_wv2/sounds.cloud.image-line.com/fl-studio';
  const page = () =>
    new Response('<!doctype html><html><head></head><body>ok</body></html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });

  it.each([
    ['another site', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'iframe' }],
    ['a same-site host', { 'Sec-Fetch-Site': 'same-site', 'Sec-Fetch-Dest': 'iframe' }],
    ['a foreign Origin without Sec-Fetch-Site', { Origin: 'https://evil.example' }],
    ['the same host on a different port without Sec-Fetch-Site', { Origin: 'https://app.example:8443' }],
    ['an opaque Origin without Sec-Fetch-Site', { Origin: 'null' }],
  ])('refuses a request from %s with 403 before anything is fetched upstream', async (_label, headers) => {
    const fetcher = vi.fn(async () => page());
    const res = await handleWv2Proxy(new Request(url, { headers }), fetcher);
    expect(res.status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('refuses a request whose Origin host differs from the request host even when Sec-Fetch-Site says same-origin', async () => {
    const fetcher = vi.fn(async () => page());
    const headers = { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Dest': 'iframe', Origin: 'https://evil.example' };
    const res = await handleWv2Proxy(new Request(url, { headers }), fetcher);
    expect(res.status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('compares only the host of a same-host Origin, so a TLS-terminating proxy is not refused', async () => {
    const fetcher = vi.fn(async () => page());
    const res = await handleWv2Proxy(new Request(url, { headers: { Origin: 'http://app.example' } }), fetcher);
    expect(res.status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a same-origin top-level navigation', { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'same-origin' }],
    ['a typed or bookmarked navigation', { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'none' }],
    ['an upper-cased document destination', { 'Sec-Fetch-Dest': 'DOCUMENT', 'Sec-Fetch-Site': 'same-origin' }],
  ])('refuses %s to /_wv2/ with 403, so the page never runs as a top-level document of the app', async (_label, h) => {
    const fetcher = vi.fn(async () => page());
    const res = await handleWv2Proxy(new Request(url, { headers: h }), fetcher);
    expect(res.status).toBe(403);
    expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'self'");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('lets the same-origin frame and its sub-resource requests through', async () => {
    for (const dest of ['iframe', 'script', 'style', 'image', 'font', 'empty']) {
      const fetcher = vi.fn(async () => page());
      const headers = { 'Sec-Fetch-Dest': dest, 'Sec-Fetch-Site': 'same-origin', Origin: 'https://app.example' };
      const res = await handleWv2Proxy(new Request(url, { headers }), fetcher);
      expect(res.status, dest).toBe(200);
      expect(fetcher, dest).toHaveBeenCalledTimes(1);
    }
    const bare = await handleWv2Proxy(
      new Request(url),
      vi.fn(async () => page()),
    );
    expect(bare.status).toBe(200);
  });

  it('lets an iframe navigation through and gives its response the frame CSP', async () => {
    const headers = { 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Site': 'same-origin' };
    const res = await handleWv2Proxy(
      new Request(url, { headers }),
      vi.fn(async () => page()),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'self'");
  });

  it.each([
    ['a stylesheet', 'text/css', 'a{}'],
    ['a plain-text document', 'text/plain; charset=utf-8', 'text'],
    ['an SVG document that can carry script', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"></svg>'],
    ['an XHTML document', 'application/xhtml+xml', '<html xmlns="http://www.w3.org/1999/xhtml"></html>'],
    ['a binary asset', 'application/octet-stream', 'bin'],
  ])('gives the frame CSP to %s read as a frame, not only to HTML (ADR-012 Stage 1)', async (_label, type, body) => {
    const headers = { 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Site': 'same-origin' };
    const fetcher = vi.fn(async () => new Response(body, { status: 200, headers: { 'Content-Type': type } }));
    const res = await handleWv2Proxy(new Request(url, { headers }), fetcher);
    expect(res.status).toBe(200);
    const csp = res.headers.get('Content-Security-Policy') ?? '';
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain("object-src 'none'");
  });

  it('replaces an upstream Content-Security-Policy with the frame CSP instead of keeping a looser one', async () => {
    const fetcher = vi.fn(
      async () =>
        new Response('text', {
          status: 200,
          headers: { 'Content-Type': 'text/plain', 'Content-Security-Policy': 'default-src *; frame-ancestors *' },
        }),
    );
    const res = await handleWv2Proxy(new Request(url), fetcher);
    const csp = res.headers.get('Content-Security-Policy') ?? '';
    expect(csp).not.toContain('*');
    expect(csp).toContain("frame-ancestors 'self'");
  });

  it('gives the frame CSP to a redirect and to a HEAD response as well', async () => {
    const redirect = await handleWv2Proxy(
      new Request(url),
      vi.fn(
        async () =>
          new Response(null, {
            status: 302,
            headers: { Location: 'https://sounds.cloud.image-line.com/fl-studio-grid' },
          }),
      ),
    );
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('Location')).toBe('/_wv2/sounds.cloud.image-line.com/fl-studio-grid');
    expect(redirect.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'self'");

    const head = await handleWv2Proxy(
      new Request(url, { method: 'HEAD' }),
      vi.fn(async () => page()),
    );
    expect(head.status).toBe(200);
    expect(head.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'self'");
  });

  it('gives the frame CSP to a refused cross-site request and a relay error too', async () => {
    const refused = await handleWv2Proxy(
      new Request(url, { headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'iframe' } }),
      vi.fn(async () => page()),
    );
    expect(refused.status).toBe(403);
    expect(refused.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'self'");

    const relayFailure = await handleWv2Proxy(
      new Request(url),
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    expect(relayFailure.status).toBe(502);
    expect(relayFailure.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'self'");
  });

  it('gives the rewritten document a frame CSP that restricts base-uri and form-action to the app', async () => {
    const res = await handleWv2Proxy(
      new Request(url),
      vi.fn(async () => page()),
    );
    const csp = res.headers.get('Content-Security-Policy') ?? '';
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(res.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
    expect(res.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
  });

  it.each([
    ['text/html; charset=utf-8', 'document'],
    ['text/css', 'stylesheet'],
  ])('refuses to rewrite an upstream %s body over 16 MiB with 502, and stops reading it (DLV-11)', async (type) => {
    const chunk = new Uint8Array(1024 * 1024).fill(0x61);
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetcher = vi.fn(async () => new Response(body, { status: 200, headers: { 'Content-Type': type } }));
    const res = await handleWv2Proxy(new Request(url), fetcher);
    expect(res.status).toBe(502);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(40);
  });

  it.each(['text/html; charset=utf-8', 'text/css'])(
    'rewrites an upstream %s body of exactly WV2_MAX_REWRITE_BYTES (DLV-11)',
    async (type) => {
      const body = 'a'.repeat(WV2_MAX_REWRITE_BYTES);
      const res = await handleWv2Proxy(
        new Request(url),
        vi.fn(async () => new Response(body, { status: 200, headers: { 'Content-Type': type } })),
      );
      expect(res.status).toBe(200);
    },
  );

  it.each(['text/html; charset=utf-8', 'text/css'])(
    'refuses an upstream %s body one byte over the cap with 502 (DLV-11)',
    async (type) => {
      const body = 'a'.repeat(WV2_MAX_REWRITE_BYTES + 1);
      const res = await handleWv2Proxy(
        new Request(url),
        vi.fn(async () => new Response(body, { status: 200, headers: { 'Content-Type': type } })),
      );
      expect(res.status).toBe(502);
      expect(await res.text()).toContain('rewrite size cap');
    },
  );

  it('fixes the rewrite cap at 16 MiB', () => {
    expect(WV2_MAX_REWRITE_BYTES).toBe(16 * 1024 * 1024);
  });

  it('lets a request whose Sec-Fetch-Site is none through when it is not a top-level document', async () => {
    const fetcher = vi.fn(async () => page());
    const headers = { 'Sec-Fetch-Site': 'none', 'Sec-Fetch-Dest': 'empty' };
    const res = await handleWv2Proxy(new Request(url, { headers }), fetcher);
    expect(res.status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    'applies the same Sec-Fetch-Site judgement to a state-changing %s: cross-site is refused before anything is fetched',
    async (method) => {
      const fetcher = vi.fn(async () => page());
      const headers = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'empty' };
      const res = await handleWv2Proxy(new Request(url, { method, body: 'x', headers }), fetcher);
      expect(res.status).toBe(403);
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('lets a same-origin %s through', async (method) => {
    const fetcher = vi.fn(async () => page());
    const headers = { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Dest': 'empty', Origin: 'https://app.example' };
    const res = await handleWv2Proxy(new Request(url, { method, body: 'x', headers }), fetcher);
    expect(res.status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('same-origin /_wv2/ bot-detection helper paths', () => {
  it.each(['/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1', '/cdn-cgi/beacon/performance'])(
    'answers %s with 204 and never calls upstream',
    async (upstreamPath) => {
      const fetcher = vi.fn(
        async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('upstream 404', { status: 404 }),
      );
      const res = await handleWv2Proxy(
        new Request(`https://app.example/_wv2/sounds.cloud.image-line.com${upstreamPath}`, {
          method: 'POST',
          body: '{}',
        }),
        fetcher,
      );
      expect(fetcher).not.toHaveBeenCalled();
      expect(res.status).toBe(204);
      expect(await res.text()).toBe('');
      expect(res.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
      expect(res.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
      expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'self'");
    },
  );

  it('refuses a cross-site request to a helper path with 403 before the 204 answer', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('ok'));
    const res = await handleWv2Proxy(
      new Request('https://app.example/_wv2/sounds.cloud.image-line.com/cdn-cgi/beacon/performance', {
        method: 'POST',
        body: '{}',
        headers: { 'Sec-Fetch-Site': 'cross-site' },
      }),
      fetcher,
    );
    expect(res.status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('still passes other /cdn-cgi/ paths and other /_wv2/ paths to upstream', async () => {
    for (const upstreamPath of [
      '/cdn-cgi/access/certs',
      '/cdn-cgi/challenge-platform',
      '/cdn-cgi/beaconx/',
      '/fl-studio',
    ]) {
      const fetcher = vi.fn(
        async (_input: RequestInfo | URL, _init?: RequestInit) =>
          new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } }),
      );
      const res = await handleWv2Proxy(
        new Request(`https://app.example/_wv2/sounds.cloud.image-line.com${upstreamPath}`),
        fetcher,
      );
      expect(fetcher, upstreamPath).toHaveBeenCalledTimes(1);
      expect(fetcher.mock.calls[0]![0], upstreamPath).toBe(`https://sounds.cloud.image-line.com${upstreamPath}`);
      expect(res.status, upstreamPath).toBe(200);
    }
  });
});

describe('same-origin /_wv2/ backoffice stub path', () => {
  const stubUrl = (query: string) => `https://app.example/_wv2/sounds.cloud.image-line.com/api_proxy.php?${query}`;
  const stubJson = '{"signedin":false}';

  it('answers a fetch().json() call with the fixed JSON as application/json and never calls upstream', async () => {
    const fetcher = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('upstream 404', { status: 404 }),
    );
    const res = await handleWv2Proxy(
      new Request(stubUrl('call=check_login_web&callback=json&source=logincheckjs'), {
        headers: { 'Sec-Fetch-Dest': 'empty' },
      }),
      fetcher,
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
    expect(await res.text()).toBe(stubJson);
    expect(res.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
    expect(res.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
    expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'self'");
  });

  it('answers a <script> JSONP load with a call to the callback as text/javascript and never calls upstream', async () => {
    const fetcher = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('upstream 404', { status: 404 }),
    );
    const res = await handleWv2Proxy(
      new Request(stubUrl('call=check_login_web&callback=jsonp_callback_1700000000000_42&source=wordpress'), {
        headers: { 'Sec-Fetch-Dest': 'script' },
      }),
      fetcher,
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
    const body = await res.text();
    expect(body).toBe(`jsonp_callback_1700000000000_42(${stubJson});`);
    expect(() => new Script(body)).not.toThrow();
  });

  it('lets the installer JSONP client use its fallback instead of passing the login object to JSON.parse', async () => {
    const fetcher = vi.fn(async () => new Response('upstream 404', { status: 404 }));
    const res = await handleWv2Proxy(
      new Request(stubUrl('call=get_version_info&callback=jsonp_callback_1700000000000_42&source=wordpress'), {
        headers: { 'Sec-Fetch-Dest': 'script' },
      }),
      fetcher,
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
    expect(await res.text()).toBe('');
  });

  it.each(['alert(1)//', '1abc', 'a-b', 'x.y', '</script><script>alert(1)', 'class', 'null', ''])(
    'answers a <script> load whose callback %j is not a JavaScript identifier with an empty script',
    async (callback) => {
      const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('ok'));
      const res = await handleWv2Proxy(
        new Request(stubUrl(`call=check_login_web&callback=${encodeURIComponent(callback)}`), {
          headers: { 'Sec-Fetch-Dest': 'script' },
        }),
        fetcher,
      );
      expect(fetcher).not.toHaveBeenCalled();
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
      expect(await res.text()).toBe('');
    },
  );

  it('answers a HEAD with the same status and Content-Type and no body, never calling upstream', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('ok'));
    const res = await handleWv2Proxy(
      new Request(stubUrl('call=check_login_web&callback=json'), {
        method: 'HEAD',
        headers: { 'Sec-Fetch-Dest': 'empty' },
      }),
      fetcher,
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
    expect(await res.text()).toBe('');
  });

  it('refuses a cross-site request to the stub with 403 before the 200 answer', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('ok'));
    const res = await handleWv2Proxy(
      new Request(stubUrl('call=check_login_web&callback=json'), {
        headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'empty' },
      }),
      fetcher,
    );
    expect(res.status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('still passes other upstream paths that only resemble the stub to upstream', async () => {
    for (const upstreamPath of ['/api_proxy.php.bak', '/api_proxy.phpx', '/x/api_proxy.php', '/api.php']) {
      const fetcher = vi.fn(
        async (_input: RequestInfo | URL, _init?: RequestInit) =>
          new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } }),
      );
      const res = await handleWv2Proxy(
        new Request(`https://app.example/_wv2/sounds.cloud.image-line.com${upstreamPath}?callback=json`),
        fetcher,
      );
      expect(fetcher, upstreamPath).toHaveBeenCalledTimes(1);
      expect(fetcher.mock.calls[0]![0], upstreamPath).toBe(
        `https://sounds.cloud.image-line.com${upstreamPath}?callback=json`,
      );
      expect(res.status, upstreamPath).toBe(200);
    }
  });
});
