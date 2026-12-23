import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const mainSrc = readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8');
const automatedSrc = readFileSync(new URL('../../src/perf/automated-browser.ts', import.meta.url), 'utf8');
const workerSrc = readFileSync(new URL('../../src/engine/worker.ts', import.meta.url), 'utf8');
const hookSrc = readFileSync(new URL('../../src/audio/worker-hook.ts', import.meta.url), 'utf8');
const appStart = mainSrc.indexOf('const app: AppApi = {');
const appBody = mainSrc.slice(appStart, mainSrc.indexOf('\n};\n', appStart));

// the telemetry read by tools/e2e, tools/boot-check, tools/smoke, tools/perf-gate and tools/plugin-run (app/dist): none of them may go
const TELEMETRY = [
  'state',
  'timeline',
  'engineLog',
  'pageLog',
  'audio',
  'screen',
  'deskDumpBase64',
  'deskDumpHash',
  'readbackDesk',
  'guestText',
  'guestFrameRate',
  'guestCpuLoad',
  'perf',
  'fileDlg',
  'saved',
  'readSaved',
  'clipboard',
  'cursor',
  'latency',
  'windowApiTrace',
  'setHz',
  'interpStats',
  'imageReads',
  'assetsReport',
  'lazy',
  'storageGate',
  'features',
  'exit',
  'error',
  'exitRequest',
  'detachedWindows',
  'engineMemoryBytes',
  'deskStats',
  'displayFrameTimes',
  'pageTitle',
  'statusText',
];

describe('window.__app (WEB-18, Issue #3074): the telemetry stays, the input and read-back calls are gone, and only an automated browser gets it', () => {
  it('GUARD: window.__app is published once, only when isAutomatedBrowser(navigator), with a fixed descriptor, and is never assigned again', () => {
    expect(mainSrc.match(/Object\.defineProperty\(window, '__app'/g)).toHaveLength(1);
    expect(mainSrc).toMatch(/^import \{ isAutomatedBrowser \} from '\.\/perf\/automated-browser\.ts';$/m);
    expect(mainSrc).toMatch(
      /^if \(isAutomatedBrowser\(navigator\)\)\n {2}Object\.defineProperty\(window, '__app', \{ value: app, writable: false, configurable: false, enumerable: false \}\);/m,
    );
    expect(mainSrc).not.toMatch(/window\.__app\s*=[^=]/);
  });

  it('GUARD: no environment variable, URL parameter or build variable decides the publishing (L-002)', () => {
    const gate = mainSrc.slice(
      mainSrc.indexOf('// Issue #3074'),
      mainSrc.indexOf("Object.defineProperty(window, '__app'"),
    );
    expect(gate).toContain('if (isAutomatedBrowser(navigator))');
    expect(gate).not.toMatch(/import\.meta\.env|process\.env|location\.search|URLSearchParams/);
  });

  it('GUARD: the automated-browser gate reads navigator.webdriver only, never the user agent (Issue #3074: a person can set the user agent)', () => {
    expect(automatedSrc).toMatch(/nav\.webdriver === true/);
    expect(automatedSrc).not.toMatch(/userAgent|HeadlessChrome/);
  });

  it('GUARD: no input injection, redraw or GL read-back is exposed on window.__app', () => {
    expect(mainSrc).not.toMatch(/^ {2}sendRaw(\(ev: RawInput\)|:)/m);
    expect(mainSrc).not.toMatch(/^ {2}settingsRedraw[(:]/m);
    expect(mainSrc).not.toMatch(/^ {2}deskGlPixelsBase64[(:]/m);
    expect(mainSrc).not.toMatch(/settingsRedraw|deskGlPixels/);
  });

  it('GUARD: the telemetry the gates read is still on the app object', () => {
    expect(appStart).toBeGreaterThan(0);
    for (const key of TELEMETRY) expect(appBody, key).toMatch(new RegExp(`^ {2}${key}\\b`, 'm'));
  });

  it('GUARD: the ASIO counters are not published on globalThis; the audio report reads them from the registered reader', () => {
    expect(workerSrc).not.toMatch(/fleAudioAsioStats/);
    expect(hookSrc).not.toMatch(/fleAudioAsioStats/);
    expect(workerSrc).toMatch(/setAsioStatsReader\(readAsioStats\);/);
  });
});
