import { describe, expect, it } from 'vitest';
import {
  CLIENT_ERROR_KINDS,
  CLIENT_ERROR_MAX_BODY,
  checkClientErrorRequest,
  parseClientErrorBody,
  sanitizeClientErrorFrame,
  sanitizeClientErrorPagePath,
  sanitizeClientErrorPayload,
  sanitizeClientErrorText,
} from '../../shared/client-error.ts';
import {
  ClientErrorReporter,
  installPageErrorReports,
  isUnexpectedEngineStop,
  CLIENT_ERROR_SESSION_MAX,
  CLIENT_ERROR_THROTTLE_MS,
  stackFrames,
  stormKey,
  WHERE_ENGINE_STOP_UNEXPECTED,
  type ClientErrorFacts,
} from '../../src/perf/client-error-reporter.ts';

const enc = (v: unknown): Uint8Array => new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v));
const base = { v: 1, kind: 'page-error', message: 'boom' };

describe('kinds', () => {
  it('are exactly the ten failure kinds of the failure beacon and the bridge', () => {
    expect([...CLIENT_ERROR_KINDS]).toEqual([
      'feature-missing',
      'no-shared-memory',
      'load-failed',
      'boot-exception',
      'engine-error',
      'engine-trap',
      'page-error',
      'unhandled-rejection',
      'no-first-idle',
      'left-before-first-idle',
    ]);
  });
});

describe('request checks', () => {
  const ok = { method: 'POST', contentType: 'application/json; charset=utf-8', host: 'app.example' };
  it('accepts a same-origin JSON POST', () => {
    expect(checkClientErrorRequest({ ...ok, secFetchSite: 'same-origin' })).toEqual({ ok: true });
    expect(checkClientErrorRequest({ ...ok, origin: 'https://app.example' })).toEqual({ ok: true });
  });
  it('answers 405 with Allow: POST to anything else', () => {
    expect(checkClientErrorRequest({ ...ok, method: 'GET' })).toMatchObject({ ok: false, status: 405, allow: 'POST' });
  });
  it('refuses a cross-site request (403), and an Origin that is not this host (403)', () => {
    expect(checkClientErrorRequest({ ...ok, secFetchSite: 'cross-site' })).toMatchObject({ status: 403 });
    expect(checkClientErrorRequest({ ...ok, origin: 'https://evil.example' })).toMatchObject({ status: 403 });
    expect(checkClientErrorRequest({ ...ok, origin: 'null' })).toMatchObject({ status: 403 });
  });
  it('refuses a body that is not JSON (415) and a body announced as too big (413)', () => {
    expect(checkClientErrorRequest({ ...ok, contentType: 'text/plain' })).toMatchObject({ status: 415 });
    expect(checkClientErrorRequest({ ...ok, contentLength: String(CLIENT_ERROR_MAX_BODY) })).toEqual({ ok: true });
    expect(checkClientErrorRequest({ ...ok, contentLength: String(CLIENT_ERROR_MAX_BODY + 1) })).toMatchObject({
      status: 413,
    });
  });
});

describe('body', () => {
  it('takes a version 1 report and refuses the rest with 400', () => {
    expect(parseClientErrorBody(enc(base)).ok).toBe(true);
    expect(parseClientErrorBody(enc({ ...base, v: 2 }))).toMatchObject({ ok: false, status: 400 });
    expect(parseClientErrorBody(enc({ ...base, kind: 'made-up' }))).toMatchObject({ ok: false, status: 400 });
    expect(parseClientErrorBody(enc({ ...base, message: 42 }))).toMatchObject({ ok: false, status: 400 });
    expect(parseClientErrorBody(enc({ ...base, message: '<!-- -->' }))).toMatchObject({ ok: false, status: 400 });
    expect(parseClientErrorBody(enc('[1]'))).toMatchObject({ ok: false, status: 400 });
    expect(parseClientErrorBody(enc('{not json'))).toMatchObject({ ok: false, status: 400 });
    expect(parseClientErrorBody(new Uint8Array([0x7b, 0xff, 0x7d]))).toMatchObject({ ok: false, status: 400 });
  });
  it('refuses more than 16 KB with 413, and takes exactly 16 KB', () => {
    expect(parseClientErrorBody(new Uint8Array(CLIENT_ERROR_MAX_BODY + 1))).toMatchObject({ status: 413 });
    const pad = 'x'.repeat(CLIENT_ERROR_MAX_BODY - enc(base).length - 20);
    const big = enc({ ...base, where: pad });
    expect(big.length).toBeLessThanOrEqual(CLIENT_ERROR_MAX_BODY);
    expect(parseClientErrorBody(big).ok).toBe(true);
  });
});

describe('free text', () => {
  it('takes URLs, query strings and hashes out', () => {
    expect(sanitizeClientErrorText('fetch https://x.example/a/b.wasm?token=1#h failed', 500)).toBe(
      'fetch <url> failed',
    );
  });
  it('takes tokens, JWTs, e-mail addresses and @mentions out', () => {
    expect(sanitizeClientErrorText('Bearer abcdefghijkl1234', 500)).toBe('Bearer <token>');
    expect(sanitizeClientErrorText('jwt eyJhbGciOi.eyJzdWIiOi.c2ln here', 500)).toBe('jwt <jwt> here');
    expect(sanitizeClientErrorText('mail alice@example.com', 500)).toBe('mail <email>');
    expect(sanitizeClientErrorText('ping @alice', 500)).toBe('ping at alice');
  });
  it('takes user and home paths out, and keeps the virtual guest and the app roots', () => {
    expect(sanitizeClientErrorText('open /home/alice/x failed', 500)).toBe('open <path>');
    expect(sanitizeClientErrorText('open "/home/alice/x" failed', 500)).toBe('open "<path>" failed');
    expect(sanitizeClientErrorText('at C:\\Users\\alice\\a.dll', 500)).toBe('at <path>');
    expect(sanitizeClientErrorText('C:\\Windows\\System32 and C:\\Program Files', 500)).toBe(
      'C:\\Windows\\System32 and C:\\Program Files',
    );
    expect(sanitizeClientErrorText('/assets/app/x.js', 500)).toBe('/assets/app/x.js');
  });
  it('takes a user path out whole when a name in it has a space (nothing after the user name stays)', () => {
    expect(sanitizeClientErrorText('C:\\Users\\John Smith\\Docs\\a.flp', 500)).toBe('<path>');
    expect(sanitizeClientErrorText('/Users/John Smith/Music/x.flp', 500)).toBe('<path>');
    expect(sanitizeClientErrorText('open C:\\Users\\John Smith\\Docs\\a.flp failed', 500)).toBe('open <path>');
    expect(sanitizeClientErrorText('cannot open C:\\Users\\John Smith', 500)).toBe('cannot open <path>');
    expect(sanitizeClientErrorText('read /home/John Smith/My Songs/x.wav: no', 500)).toBe('read <path>');
    expect(sanitizeClientErrorFrame('at f (C:\\Users\\John Smith\\x.js:1:2)')).toBe('at f (<path>:1:2)');
    const parsed = parseClientErrorBody(
      enc({
        ...base,
        message: 'read C:\\Users\\John Smith\\x.flp failed',
        stack: ['at f (/Users/John Smith/x.js:1:2)'],
      }),
    );
    expect(parsed).toMatchObject({ ok: true });
    expect(JSON.stringify(parsed)).not.toMatch(/Smith|John/);
  });
  it("takes a user path out whole when a name in it has an apostrophe (nothing after the O' stays)", () => {
    expect(sanitizeClientErrorText("C:\\Users\\O'Brien\\Music\\x.flp", 500)).toBe('<path>');
    expect(sanitizeClientErrorText("/Users/O'Brien/Music/x.flp", 500)).toBe('<path>');
    expect(sanitizeClientErrorText("cannot open C:\\Users\\O'Brien", 500)).toBe('cannot open <path>');
    expect(sanitizeClientErrorText("read '/home/O'Brien/x.wav' failed", 500)).toBe("read '<path>' failed");
    expect(sanitizeClientErrorFrame("at f (C:\\Users\\O'Brien\\x.js:1:2)")).toBe('at f (<path>:1:2)');
    expect(sanitizeClientErrorFrame("at f (/Users/O'Brien/x.js:1:2)")).toBe('at f (<path>:1:2)');
    const parsed = parseClientErrorBody(
      enc({
        ...base,
        message: "read C:\\Users\\O'Brien\\x.flp failed",
        stack: ["at f (/Users/O'Brien/x.js:1:2)"],
      }),
    );
    expect(parsed).toMatchObject({ ok: true });
    expect(JSON.stringify(parsed)).not.toMatch(/Brien/);
  });
  it('takes a user path out whole when the file name in it has three words (nothing after the first word stays)', () => {
    expect(sanitizeClientErrorText('C:\\Users\\John\\Desktop\\Summer Vibes Demo.flp', 500)).toBe('<path>');
    expect(sanitizeClientErrorText('/Users/John/Music/Summer Vibes Demo.flp', 500)).toBe('<path>');
    expect(sanitizeClientErrorText('open /home/John/Summer Vibes Demo.flp now', 500)).toBe('open <path>');
    expect(sanitizeClientErrorText('D:\\Music\\Summer Vibes Demo.wav failed', 500)).toBe('<path>');
    expect(sanitizeClientErrorText('Music\\Summer Vibes Demo.flp', 500)).toBe('Music\\<file>');
    const parsed = parseClientErrorBody(
      enc({
        ...base,
        message: 'read C:\\Users\\John\\Desktop\\Summer Vibes Demo.flp failed',
        stack: ['at f (/Users/John/Music/Summer Vibes Demo.flp:1:2)'],
      }),
    );
    expect(parsed).toMatchObject({ ok: true });
    expect(JSON.stringify(parsed)).not.toMatch(/Vibes|Summer|Demo|John/);
  });
  it.each([
    String.raw`C:\Users\John\Desktop\Summer Vibes Demo.als`,
    '/Users/John/Music/Summer Vibes.cpr',
    String.raw`C:\Users\John\Desktop\Summer Vibes.custom`,
    '/Users/John/Music/Summer Vibes.custom',
    String.raw`C:\Users\John\Documents\My Project`,
    '/home/John/Documents/My Project',
    String.raw`\\storage\share\My Project`,
    `C:\\Users\\John\\${'Private Folder '.repeat(12)}\\My Project`,
    `/home/John/${'Private Folder '.repeat(12)}/My Project`,
    '/home/John/Session.wav Private Folder',
    '/home/John/alice@example.com Private Folder',
  ])('redacts the whole private path, independent of extension and component length: %s', (path) => {
    expect(sanitizeClientErrorText(`open ${path}`, 500)).toBe('open <path>');
    expect(sanitizeClientErrorText(`open "${path}" failed`, 500)).toBe('open "<path>" failed');
    expect(parseClientErrorBody(enc({ ...base, message: path, stack: [`at f (${path}:1:2)`] }))).toMatchObject({
      ok: true,
      value: { message: '<path>', stack: ['at f (<path>:1:2)'] },
    });
  });
  it.each([
    'als',
    'cpr',
    'logicx',
    'aup3',
    'vst3',
    'wave',
    'wv',
    'rar',
    '7z',
    'fsc',
    'nfp',
    'fpc',
    'rpp',
    'ptx',
    'ptf',
    'sesx',
    'bwproject',
    'cwp',
    'dawproject',
    'npr',
    'ardour',
  ])('redacts .%s file names of the user', (extension) => {
    expect(sanitizeClientErrorText(`Private.${extension} failed`, 500)).toBe('<file> failed');
  });
  it('takes a user path out when it follows a bracket, a colon or any other non-name character', () => {
    expect(sanitizeClientErrorText('[/home/alice/x.wav]', 500)).toBe('[<path>');
    expect(sanitizeClientErrorText('{/root/x.wav}', 500)).toBe('{<path>');
    expect(sanitizeClientErrorText('Error:/Users/john/Music/Track.flp', 500)).toBe('Error:<path>');
    expect(sanitizeClientErrorText('Error:C:\\Users\\john\\Music\\Track.flp', 500)).toBe('Error:<path>');
    expect(sanitizeClientErrorText('\\Users\\John\\Music\\Track.flp', 500)).toBe('<path>');
    expect(sanitizeClientErrorText('open \\home\\alice\\x.wav', 500)).toBe('open <path>');
    const parsed = parseClientErrorBody(
      enc({ ...base, message: 'Error:/Users/john/Music/Track.flp', plugin: '[/home/alice/x.wav]' }),
    );
    expect(parsed).toMatchObject({ ok: true, value: { message: 'Error:<path>', plugin: '[<path>' } });
    expect(JSON.stringify(parsed)).not.toMatch(/john|alice/);
  });
  it('keeps an angle bracket inside a user path, so no text after it stays out', () => {
    expect(sanitizeClientErrorText('open /home/alice/Mix <Final>/x.js', 500)).toBe('open <path>');
    expect(sanitizeClientErrorText('open /home/alice/Mix >Final/x.js', 500)).toBe('open <path>');
    expect(sanitizeClientErrorText("read '/home/O'<Final>Brien/x.wav' failed", 500)).toBe("read '<path>' failed");
    expect(sanitizeClientErrorFrame('at f (/Users/John/Music>Final/x.js:1:2)')).toBe('at f (<path>:1:2)');
    expect(sanitizeClientErrorFrame('at f (/Users/John/Music<Final/x.js:1:2)')).toBe('at f (<path>:1:2)');
    const parsed = parseClientErrorBody(
      enc({
        ...base,
        message: 'open /home/alice/Mix <Final>/x.js',
        stack: ['at f (/Users/John/Music>Final/x.js:1:2)'],
      }),
    );
    expect(parsed).toMatchObject({ ok: true, value: { message: 'open <path>', stack: ['at f (<path>:1:2)'] } });
    expect(JSON.stringify(parsed)).not.toMatch(/Final|Music|Brien|alice|John/);
  });
  it('takes a user path out whole when a name in it has a colon (a line and column of a stack frame still end it)', () => {
    expect(sanitizeClientErrorText('C:\\Users\\John\\Desktop\\Track 1: My Song Demo.flp', 500)).toBe('<path>');
    expect(sanitizeClientErrorText('/Users/John/Music/Track 1: My Song Demo.flp', 500)).toBe('<path>');
    expect(sanitizeClientErrorText('read /Users/John/Music/Track 1: My Song Demo.flp', 500)).toBe('read <path>');
    expect(sanitizeClientErrorFrame('at f (/Users/John/Track 1: My Song.js:1:2)')).toBe('at f (<path>:1:2)');
    const parsed = parseClientErrorBody(
      enc({ ...base, message: 'read C:\\Users\\John\\Track 1: My Song.flp', stack: ['at f (/Users/John/x.js:1:2)'] }),
    );
    expect(parsed).toMatchObject({ ok: true, value: { message: 'read <path>', stack: ['at f (<path>:1:2)'] } });
    expect(JSON.stringify(parsed)).not.toMatch(/John|Song/);
  });
  it('takes a quoted user file name out whole, up to its matching quote', () => {
    expect(sanitizeClientErrorText("'Summer Vibes.flp'", 500)).toBe("'<file>'");
    expect(sanitizeClientErrorText('open "Summer Vibes Demo.flp" now', 500)).toBe('open "<file>" now');
    expect(sanitizeClientErrorText('open "Track 1: My Song.flp" now', 500)).toBe('open "<file>" now');
    expect(sanitizeClientErrorText("open 'O'Brien Song.flp' now", 500)).toBe("open '<file>' now");
    expect(sanitizeClientErrorText('say "Joe\'s Song.wav"', 500)).toBe('say "<file>"');
  });
  it('takes each unquoted user file name out, up to its extension, and the name after it too', () => {
    expect(sanitizeClientErrorText('My Song.flp and Other Track.wav', 500)).not.toMatch(/Song|Other|Track/);
    expect(sanitizeClientErrorText('Track (Final) Mix.flp', 500)).toBe('<file>');
    expect(sanitizeClientErrorText('Track [Final].flp', 500)).toBe('<file>');
    expect(sanitizeClientErrorText('Track: My Song.flp', 500)).toBe('<file>');
    expect(sanitizeClientErrorText("O'Brien Song.flp", 500)).toBe('<file>');
  });
  it('takes an unquoted name out whole when it has an apostrophe-space, a bar, an equals sign or angle brackets in it', () => {
    expect(sanitizeClientErrorText("Rock 'n' Roll Mix.flp", 500)).toBe('<file>');
    expect(sanitizeClientErrorText('Mix | Final.flp', 500)).toBe('<file>');
    expect(sanitizeClientErrorText('Track 1 = Intro.wav', 500)).toBe('<file>');
    expect(sanitizeClientErrorText('Mix <Final> Cut.flp now', 500)).toBe('<file> now');
    expect(sanitizeClientErrorText("load Rock 'n' Roll Mix.flp failed", 500)).toBe('<file> failed');
    const parsed = parseClientErrorBody(
      enc({
        ...base,
        message: "load Rock 'n' Roll Mix.flp failed",
        plugin: 'Mix | Final.flp',
        stack: ["at f (/Users/John/Rock 'n' Roll/x.js:1:2)"],
      }),
    );
    expect(parsed).toMatchObject({
      ok: true,
      value: { message: '<file> failed', plugin: '<file>', stack: ['at f (<path>:1:2)'] },
    });
    expect(JSON.stringify(parsed)).not.toMatch(/Rock|Roll|Mix|Final|John/);
  });
  it("takes a user path out whole when a folder in it has an apostrophe-space (Rock 'n' Roll)", () => {
    expect(sanitizeClientErrorText("/Users/John/Rock 'n' Roll/x.flp", 500)).toBe('<path>');
    expect(sanitizeClientErrorText("C:\\Users\\John\\Rock 'n' Roll\\x.flp", 500)).toBe('<path>');
    expect(sanitizeClientErrorText("read '/home/John/Rock 'n' Roll/x.wav' failed", 500)).toBe("read '<path>' failed");
    expect(sanitizeClientErrorText("read '/home/O'Brien/x.wav' failed", 500)).toBe("read '<path>' failed");
  });
  it('keeps an unclosed apostrophe-quoted path going to the end, when its name has an apostrophe-space in it', () => {
    expect(sanitizeClientErrorText("Cannot load '/home/John/Rock 'n' Roll/x.wav", 500)).toBe("Cannot load '<path>");
    expect(sanitizeClientErrorText("Cannot load 'C:\\Users\\John\\Desktop\\Rock 'n' Roll\\x.wav", 500)).toBe(
      "Cannot load '<path>",
    );
    expect(sanitizeClientErrorText("Cannot load '/home/John/Rock 'n' Roll Mix.flp", 500)).toBe("Cannot load '<path>");
    const parsed = parseClientErrorBody(
      enc({
        ...base,
        message: "Cannot load '/home/John/Rock 'n' Roll/x.wav",
        stack: ["at f (/Users/John/Rock 'n' Roll/x.js:1:2)"],
      }),
    );
    expect(parsed).toMatchObject({ ok: true, value: { message: "Cannot load '<path>", stack: ['at f (<path>:1:2)'] } });
    expect(JSON.stringify(parsed)).not.toMatch(/Rock|Roll|John|Mix/);
  });
  it('takes an unclosed apostrophe-quoted path out to the end, also when its name ends in an extension not in the list', () => {
    expect(sanitizeClientErrorText("Cannot load '/home/John/Rock 'n' Roll", 500)).toBe("Cannot load '<path>");
    expect(sanitizeClientErrorText("Cannot load '/home/John/Rock 'n' Roll.rpp", 500)).toBe("Cannot load '<path>");
    const parsed = parseClientErrorBody(
      enc({
        ...base,
        message: "Cannot load '/home/John/Rock 'n' Roll.rpp",
        stack: ["at f (/Users/John/Rock 'n' Roll.js:1:2)"],
      }),
    );
    expect(parsed).toMatchObject({ ok: true, value: { message: "Cannot load '<path>", stack: ['at f (<path>:1:2)'] } });
    expect(JSON.stringify(parsed)).not.toMatch(/Rock|Roll|John|rpp|\.js/);
  });
  it('keeps a double quote inside a user path or file name, so no word of the name stays', () => {
    expect(sanitizeClientErrorText('/Users/John/My "Best" Song.flp', 500)).toBe('<path>');
    expect(sanitizeClientErrorText('read /Users/John/My "Best" Song.flp failed', 500)).toBe('read <path>');
    expect(sanitizeClientErrorText('My "Best" Song.flp', 500)).toBe('<file>');
    expect(sanitizeClientErrorText('open "My "Best" Song.flp" now', 500)).toBe('open "<file>" now');
    expect(sanitizeClientErrorText('open "/Users/John/My "Best" Song.flp" now', 500)).toBe('open "<path>" now');
    const parsed = parseClientErrorBody(
      enc({
        ...base,
        message: 'read /Users/John/My "Best" Song.flp failed',
        stack: ['at f (/Users/John/My "Best" Song.flp:1:2)'],
      }),
    );
    expect(parsed).toMatchObject({ ok: true, value: { message: 'read <path>', stack: ['at f (<path>:1:2)'] } });
    expect(JSON.stringify(parsed)).not.toMatch(/Best|John|Song|My/);
  });
  it('keeps a double quote inside a name whatever its extension, so no word after it stays out', () => {
    expect(sanitizeClientErrorText('open /Users/John/My "Best" Song.rpp', 500)).toBe('open <path>');
    expect(sanitizeClientErrorFrame('at f (/Users/John/My "Best" Song.js:1:2)')).toBe('at f (<path>:1:2)');
    expect(sanitizeClientErrorText('open "/Users/John/My "Best" Song.rpp" now', 500)).not.toMatch(/Best|John|Song|rpp/);
    const parsed = parseClientErrorBody(
      enc({
        ...base,
        message: 'open /Users/John/My "Best" Song.rpp',
        stack: ['at f (/Users/John/My "Best" Song.js:1:2)'],
      }),
    );
    expect(parsed).toMatchObject({ ok: true, value: { message: 'open <path>', stack: ['at f (<path>:1:2)'] } });
    expect(JSON.stringify(parsed)).not.toMatch(/Best|John|Song|My|rpp|\.js/);
  });
  it('takes a tilde or an environment-variable home out, as an operating system home', () => {
    expect(sanitizeClientErrorText('open ~/Music/x.flp', 500)).toBe('open <path>');
    expect(sanitizeClientErrorText('open %USERPROFILE%\\Music\\x.wav', 500)).toBe('open <path>');
    expect(sanitizeClientErrorText('ratio 50%, 100% done', 500)).toBe('ratio 50%, 100% done');
  });
  it('takes user file names, IP addresses, comments and fences out', () => {
    expect(sanitizeClientErrorText('open My Song.flp now', 500)).toBe('<file> now');
    expect(sanitizeClientErrorText('peer 192.168.1.20 and fe80:0:0:0:1:2:3:4', 500)).toBe('peer <ip> and <ip>');
    expect(sanitizeClientErrorText('a <!-- b --> ```c```', 500)).toBe('a b c');
    expect(sanitizeClientErrorText('a <!-- b --!> c', 500)).toBe('a b c');
  });
  it('takes a URL or a token out whole, however long it is (no cap of its own that would let the tail through)', () => {
    const tail = 'secret-tail-'.repeat(60);
    expect(sanitizeClientErrorText(`fetch https://x.example/a/b.wasm?t=${tail}#h failed`, 500)).toBe(
      'fetch <url> failed',
    );
    expect(sanitizeClientErrorText(`get https://x.example/${'p/'.repeat(300)}end?t=${tail}`, 500)).toBe('get <url>');
    const token = 'Ab1'.repeat(200);
    expect(sanitizeClientErrorText(`Bearer ${token}${tail}`, 500)).toBe('Bearer <token>');
    expect(sanitizeClientErrorFrame(`at f (https://x.example/assets/app/a.js?t=${tail}:1:2)`)).toBe(
      'at f (/assets/app/a.js:1:2)',
    );
  });
  it('removes control characters and caps the length in characters', () => {
    expect(sanitizeClientErrorText('a\u0000b\nc', 500)).toBe('a b c');
    expect(sanitizeClientErrorText('😀'.repeat(10), 3)).toBe('😀😀😀');
  });
});

describe('stack frames', () => {
  it('keep the last three path segments, the line and the column of an http(s) frame', () => {
    expect(sanitizeClientErrorFrame('at render (https://app.example/assets/app/main.abc123.js?v=2:10:5)')).toBe(
      'at render (/assets/app/main.abc123.js:10:5)',
    );
    expect(sanitizeClientErrorFrame('at f (https://h.example/a/b/c/d/e.js:1:2)')).toBe('at f (/.../c/d/e.js:1:2)');
  });
  it('keep an extension frame as scheme and file name, without its id', () => {
    expect(sanitizeClientErrorFrame('at g (chrome-extension://abcdefghijklmnop/content/inject.js:3:4)')).toBe(
      'at g (chrome-extension://<ext>/inject.js:3:4)',
    );
    expect(sanitizeClientErrorFrame('moz-extension://id/x.js:1:1')).toBe('moz-extension://<ext>/x.js:1:1');
  });
  it('keep no path of a file: frame, only its line and column', () => {
    expect(sanitizeClientErrorFrame('at f (file:///Users/john/Music/Track.js:1:2)')).toBe('at f (<url>:1:2)');
  });
  it('is at most 220 characters', () => {
    expect(Array.from(sanitizeClientErrorFrame(`at ${'x'.repeat(400)}`)).length).toBeLessThanOrEqual(220);
  });
  it('keeps at most twelve frames of a payload', () => {
    const p = sanitizeClientErrorPayload({ ...base, stack: Array.from({ length: 20 }, (_, i) => `at f${i}`) });
    expect(p?.stack.length).toBe(12);
  });
});

describe('payload fields', () => {
  it('takes the bundle sha only as 7 to 40 hex digits, lower case', () => {
    const b = (sha: string) => sanitizeClientErrorPayload({ ...base, bundle: { version: '1.0', sha } })?.bundle?.sha;
    expect(b('ABCDEF1')).toBe('abcdef1');
    expect(b('abc')).toBeNull();
    expect(b('g'.repeat(8))).toBeNull();
  });
  it('gives null for a page path with a query, a hash, or an operating system root', () => {
    expect(sanitizeClientErrorPagePath('/app/x?token=1#f')).toBe('/app/x');
    expect(sanitizeClientErrorPagePath('/home/alice')).toBeNull();
    expect(sanitizeClientErrorPagePath('/Users/alice')).toBeNull();
    expect(sanitizeClientErrorPagePath('relative')).toBeNull();
  });
  it('gives null for a page time outside 0 .. 86 400 000 or not a whole number', () => {
    const ms = (pageMs: unknown) => sanitizeClientErrorPayload({ ...base, pageMs })?.pageMs;
    expect(ms(1234)).toBe(1234);
    expect(ms(1.5)).toBeNull();
    expect(ms(-1)).toBeNull();
    expect(ms(86_400_001)).toBeNull();
  });
  it('gives null for an engine stop whose three texts are all empty', () => {
    const stop = (s: unknown) => sanitizeClientErrorPayload({ ...base, engineStop: s })?.engineStop;
    expect(stop({ lastEngine: '', stopLine: '', abortKind: null, memoryBytes: 10 })).toBeNull();
    expect(stop({ lastEngine: 'ss_x', stopLine: '', abortKind: null, memoryBytes: 10 })).toEqual({
      lastEngine: 'ss_x',
      stopLine: '',
      abortKind: null,
      memoryBytes: 10,
    });
  });
  it('gives null for a capability record that has no boolean at all', () => {
    expect(sanitizeClientErrorPayload({ ...base, capabilities: { webgl2: 'yes' } })?.capabilities).toBeNull();
    expect(sanitizeClientErrorPayload({ ...base, capabilities: { webgl2: true } })?.capabilities?.webgl2).toBe(true);
  });
  it('drops the fields that the report does not know (no token, cookie, address, user agent)', () => {
    const p = sanitizeClientErrorPayload({
      ...base,
      email: 'alice@example.com',
      sub: 'abc',
      cookie: 'a=b',
      authorization: 'Bearer x',
      ip: '1.2.3.4',
      userAgent: 'raw UA',
    });
    expect(Object.keys(p ?? {}).sort()).toEqual(
      [
        'v',
        'kind',
        'message',
        'where',
        'stage',
        'stack',
        'engineStop',
        'plugin',
        'bundle',
        'browser',
        'capabilities',
        'pagePath',
        'pageMs',
      ].sort(),
    );
  });
});

describe('stack text of the page', () => {
  it('keeps the frames and drops the message line', () => {
    const stack =
      'TypeError: nope\n    at a (https://x.example/a/b/c.js:1:2)\n    at b (https://x.example/a/b/d.js:3:4)';
    expect(stackFrames(stack)).toEqual([
      'at a (https://x.example/a/b/c.js:1:2)',
      'at b (https://x.example/a/b/d.js:3:4)',
    ]);
    expect(stackFrames(null, 'x.js:1:2')).toEqual(['x.js:1:2']);
  });
});

function reporterWith(opts: {
  post?: (b: string) => Promise<void>;
  now?: () => number;
  facts?: () => ClientErrorFacts;
}) {
  const sent: string[] = [];
  let t = 10_000;
  const reporter = new ClientErrorReporter({
    facts: opts.facts ?? (() => ({ bundle: null, browser: null, capabilities: null, pagePath: '/', pageMs: 5 })),
    post: opts.post ?? (async (b) => void sent.push(b)),
    now: opts.now ?? (() => t),
  });
  return { reporter, sent, advance: (ms: number) => (t += ms) };
}

describe('report of the page', () => {
  it('sends a flat version 1 report with the page facts', () => {
    const { reporter, sent } = reporterWith({
      facts: () => ({
        bundle: { version: '1.2', sha: 'abcdef123456' },
        browser: { name: 'Chrome', version: '120.0', os: 'Linux', arch: null, mobile: false },
        capabilities: null,
        pagePath: '/',
        pageMs: 1500.7,
      }),
    });
    expect(reporter.report({ kind: 'engine-error', message: 'x failed', where: 'lazy-asset', stage: 'lazy' })).toBe(
      true,
    );
    const body = JSON.parse(sent[0] ?? '{}') as Record<string, unknown>;
    expect(body).toMatchObject({ v: 1, kind: 'engine-error', message: 'x failed', where: 'lazy-asset', pageMs: 1500 });
    expect(body.bundle).toEqual({ version: '1.2', sha: 'abcdef123456' });
  });
  it('sends a report whose bytes (not only its characters) fit the Worker limit, however many multi-byte characters it has', () => {
    const { reporter, sent } = reporterWith({});
    const stack = Array.from(
      { length: 20 },
      (_, i) => `    at f${i} (https://app.example/assets/app/${'😀'.repeat(200)}.js:1:${i})`,
    ).join('\n');
    expect(reporter.report({ kind: 'page-error', message: '😀'.repeat(600), stack })).toBe(true);
    expect(new TextEncoder().encode(sent[0] ?? '').byteLength).toBeLessThanOrEqual(CLIENT_ERROR_MAX_BODY);
  });
  it('sends the same failure once: the numbers and addresses of the key are normalised', () => {
    const { reporter, sent, advance } = reporterWith({});
    expect(reporter.report({ kind: 'page-error', message: 'at 0x1f3a: boom 12' })).toBe(true);
    advance(CLIENT_ERROR_THROTTLE_MS);
    expect(reporter.report({ kind: 'page-error', message: 'at 0x2b4c: boom 99' })).toBe(false);
    expect(sent.length).toBe(1);
    expect(stormKey('page-error', 'a 1', 'f:1:2')).toBe(stormKey('page-error', 'a 2', 'f:9:9'));
  });
  it('sends at most CLIENT_ERROR_SESSION_MAX reports per page', () => {
    const { reporter, sent, advance } = reporterWith({});
    for (let i = 0; i < CLIENT_ERROR_SESSION_MAX + 3; i++) {
      advance(CLIENT_ERROR_THROTTLE_MS);
      reporter.report({ kind: 'page-error', message: `distinct ${'z'.repeat(i)}` });
    }
    expect(sent.length).toBe(CLIENT_ERROR_SESSION_MAX);
  });
  it('waits CLIENT_ERROR_THROTTLE_MS between two reports, except the first trap and the unexpected stop', () => {
    const { reporter, sent, advance } = reporterWith({});
    expect(reporter.report({ kind: 'page-error', message: 'first' })).toBe(true);
    expect(reporter.report({ kind: 'load-failed', message: 'second' })).toBe(false);
    expect(reporter.report({ kind: 'engine-trap', message: 'trap' })).toBe(true);
    expect(reporter.report({ kind: 'engine-error', where: WHERE_ENGINE_STOP_UNEXPECTED, message: 'stop' })).toBe(true);
    advance(CLIENT_ERROR_THROTTLE_MS);
    expect(reporter.report({ kind: 'load-failed', message: 'third' })).toBe(true);
    expect(sent.length).toBe(4);
  });
  it('is silent when the post fails, and when the facts throw', () => {
    const failing = reporterWith({ post: () => Promise.reject(new Error('offline')) });
    expect(() => failing.reporter.report({ kind: 'page-error', message: 'x' })).not.toThrow();
    const broken = reporterWith({
      facts: () => {
        throw new Error('no facts');
      },
    });
    expect(broken.reporter.report({ kind: 'page-error', message: 'x' })).toBe(false);
  });
  it('reads the page facts only for a report that goes out (a repeat or a throttled one reads none)', () => {
    let reads = 0;
    const { reporter, advance } = reporterWith({
      facts: () => {
        reads++;
        return { bundle: null, browser: null, capabilities: null, pagePath: '/', pageMs: 5 };
      },
    });
    expect(reporter.report({ kind: 'page-error', message: 'once' })).toBe(true);
    expect(reporter.report({ kind: 'page-error', message: 'once' })).toBe(false);
    expect(reporter.report({ kind: 'load-failed', message: 'throttled' })).toBe(false);
    expect(reads).toBe(1);
    advance(CLIENT_ERROR_THROTTLE_MS);
    expect(reporter.report({ kind: 'load-failed', message: 'later' })).toBe(true);
    expect(reads).toBe(2);
  });
  it('lets the first engine trap through the session limit, and not a second one', () => {
    const { reporter, sent, advance } = reporterWith({});
    for (let i = 0; i < CLIENT_ERROR_SESSION_MAX; i++) {
      advance(CLIENT_ERROR_THROTTLE_MS);
      reporter.report({ kind: 'page-error', message: `distinct ${'z'.repeat(i)}` });
    }
    advance(CLIENT_ERROR_THROTTLE_MS);
    expect(reporter.report({ kind: 'engine-trap', message: 'the engine trapped' })).toBe(true);
    advance(CLIENT_ERROR_THROTTLE_MS);
    expect(reporter.report({ kind: 'engine-trap', message: 'the engine trapped again' })).toBe(false);
    expect(sent.length).toBe(CLIENT_ERROR_SESSION_MAX + 1);
  });
  it('lets the first unexpected engine stop through the session limit and the throttle, and sends nothing without a message', () => {
    const { reporter, sent, advance } = reporterWith({});
    for (let i = 0; i < CLIENT_ERROR_SESSION_MAX; i++) {
      advance(CLIENT_ERROR_THROTTLE_MS);
      reporter.report({ kind: 'page-error', message: `distinct ${'y'.repeat(i)}` });
    }
    expect(reporter.report({ kind: 'engine-error', where: WHERE_ENGINE_STOP_UNEXPECTED, message: 'stopped' })).toBe(
      true,
    );
    expect(reporter.report({ kind: 'engine-error', message: ' \n ' })).toBe(false);
    expect(sent.length).toBe(CLIENT_ERROR_SESSION_MAX + 1);
  });
});

describe('an engine that stopped by itself', () => {
  const none = { endRequested: false, exitRequested: false, pageLeft: false };
  it('is reported when the engine stopped and the page asked for no end', () => {
    expect(isUnexpectedEngineStop('stopped', none)).toBe(true);
  });
  it('is not reported when the page asked for the end: its stop, its exit request (window.__app.exitRequest), or the page being left', () => {
    expect(isUnexpectedEngineStop('stopped', { ...none, endRequested: true })).toBe(false);
    expect(isUnexpectedEngineStop('stopped', { ...none, exitRequested: true })).toBe(false);
    expect(isUnexpectedEngineStop('stopped', { ...none, pageLeft: true })).toBe(false);
  });
  it('is not a stop when the engine finished or trapped (a trap is reported on its own)', () => {
    expect(isUnexpectedEngineStop('finished', none)).toBe(false);
    expect(isUnexpectedEngineStop('trap', none)).toBe(false);
  });
});

describe('the page hooks', () => {
  // a fake of window: the listeners are kept, and the test fires them
  function windowFake() {
    const listeners = new Map<string, (ev: Event) => void>();
    return {
      target: {
        addEventListener(type: string, fn: (ev: Event) => void) {
          listeners.set(type, fn);
        },
      },
      fire: (type: string, ev: object) => listeners.get(type)?.(ev as Event),
    };
  }

  it('an uncaught error keeps the frames of its stack, without the scheme, host or query of the file', () => {
    const { reporter, sent } = reporterWith({});
    const w = windowFake();
    installPageErrorReports(w.target, reporter);
    w.fire('error', {
      message: 'Cannot read properties of undefined',
      filename: 'https://host.example/assets/app.js?v=1',
      lineno: 10,
      colno: 5,
      error: { stack: 'TypeError: x\n    at f (https://host.example/assets/app.js?v=1:10:5)' },
    });
    expect(sent.length).toBe(1);
    const body = JSON.parse(sent[0] ?? '{}') as { kind: string; stack: string[] };
    expect(body.kind).toBe('page-error');
    expect(body.stack).toEqual(['at f (/assets/app.js:10:5)']);
  });

  it('an uncaught error without a stack reports its place (file, line and column) as the one frame', () => {
    const { reporter, sent } = reporterWith({});
    const w = windowFake();
    installPageErrorReports(w.target, reporter);
    w.fire('error', {
      message: 'Script error.',
      filename: 'https://host.example/worker-lazy-bytes.js',
      lineno: 3,
      colno: 7,
      error: undefined,
    });
    const body = JSON.parse(sent[0] ?? '{}') as { stack: string[] };
    expect(body.stack).toEqual(['/worker-lazy-bytes.js:3:7']);
  });

  it('an unhandled rejection is reported as unhandled-rejection with the stack of its reason', () => {
    const { reporter, sent } = reporterWith({});
    const w = windowFake();
    installPageErrorReports(w.target, reporter);
    w.fire('unhandledrejection', {
      reason: { message: 'load failed', stack: 'Error: load failed\n    at g (https://host.example/static/a.js:2:3)' },
    });
    const body = JSON.parse(sent[0] ?? '{}') as { kind: string; message: string; stack: string[] };
    expect(body).toMatchObject({ kind: 'unhandled-rejection', message: 'load failed' });
    expect(body.stack).toEqual(['at g (/static/a.js:2:3)']);
  });
});
