import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const mainSrc = readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8');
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

describe('window.__app (WEB-18): the telemetry stays, the input and read-back calls are gone', () => {
  it('GUARD: window.__app is published once with a fixed descriptor and is never assigned again', () => {
    expect(mainSrc.match(/Object\.defineProperty\(window, '__app'/g)).toHaveLength(1);
    expect(mainSrc).toMatch(
      /Object\.defineProperty\(window, '__app', \{ value: app, writable: false, configurable: false, enumerable: false \}\);/,
    );
    expect(mainSrc).not.toMatch(/window\.__app\s*=[^=]/);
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
