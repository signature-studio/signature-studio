#!/usr/bin/env node
// spec/boot-bundle.test.mjs : tools/boot-check/boot-bundle.mjs の起動の合成を、合成の結果とダミーの起動で確かめる。1 回目はコールド起動(coldMs)、続く 3 回はウォーム起動。elapsedMs は温かい 3 回の中央値(その run の他の項目も、その run の値)、samples は温かい 3 回の elapsedMs を測った順に出す。error は 1 回目の停止、次に温かい 3 回のどれかの停止(1 回でも error・idle でない・STAND-IN なら、その error)。1 回目が 60,000 ms を超えたら「cold boot too slow」。使い方の誤りは終了コード 2。
// 実際の Chrome は使わない(bootSeries にダミーの起動を渡す)。終了コード 0 = 全部通った。
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = path.join(ROOT, 'tools/boot-check/boot-bundle.mjs');
let failed = 0;
const ok = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) console.log(`ok   ${name}`);
  else {
    failed++;
    console.log(`FAIL ${name}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
  }
};
const check = (name, fn, want) => {
  try { ok(name, fn(), want); } catch (e) {
    failed++;
    console.log(`FAIL ${name}: ${e.message}`);
  }
};
// one start's JSON, as bootBundle's out has it (the fields the check prints)
const start = (state, elapsedMs, extra = {}) => ({
  startedAt: '2026-11-25T00:00:00.000Z', state, engineKind: 'k', timelineIdle: elapsedMs, engineLog30: [], standIn: false,
  documentTitle: 't', elapsedMs, loadavg: [0, 0, 0], chromeVersion: 'c', error: null, ...extra,
});
const COLD = start('engine-idle', 17714);
const WARM = start('engine-idle', 11494, { timelineIdle: 11400, engineKind: 'warm-kind' });
const WARMS = [WARM, WARM, WARM];

const { composeBoot, bootSeries, measureBoot, POLL_MS, FINAL, formatCdpError } = await import(pathToFileURL(TOOL).href).catch((e) => ({ composeBoot: undefined, bootSeries: undefined, measureBoot: undefined, POLL_MS: undefined, FINAL: undefined, formatCdpError: undefined, importError: e }));

check('合成: elapsedMs は温かい 3 回の中央値(11494)', () => composeBoot(COLD, WARMS).elapsedMs, 11494);
check('合成: coldMs は 1 回目の elapsedMs(17714)', () => composeBoot(COLD, WARMS).coldMs, 17714);
check('合成: state・error・standIn は、温かい 3 回が正常なら、中央値の run の値で、error は null', () => {
  const o = composeBoot(COLD, WARMS);
  return [o.state, o.error, o.standIn];
}, ['engine-idle', null, false]);
check('合成: 他の項目(timelineIdle・engineKind)も、中央値の run の値', () => {
  const o = composeBoot(COLD, WARMS);
  return [o.timelineIdle, o.engineKind];
}, [11400, 'warm-kind']);
check('合成: 1 回目の error は、そのまま error として出る(温かい 3 回が正常でも)', () => {
  const o = composeBoot(start('error', 3000, { error: 'x' }), WARMS);
  return [o.error, o.coldMs];
}, ['x', 3000]);
check('合成: 1 回目の error が null でも state が engine-idle でなければ、失敗(error が出る)', () => composeBoot(start('error', 3000), WARMS).error.includes('cold start: state error'), true);
check('合成: 1 回目が exited でも失敗', () => composeBoot(start('exited', 3000), WARMS).error.includes('cold start: state exited'), true);
check('合成: 1 回目が STAND-IN なら、error に cold start: STAND-IN が出る', () => composeBoot(start('engine-idle', 17000, { standIn: true }), WARMS).error, 'cold start: STAND-IN');
check('合成: 1 回目の state 不正は STAND-IN より先に報告される', () => composeBoot(start('exited', 3000, { standIn: true }), WARMS).error, 'cold start: state exited');
check('合成: 1 回目と温かい 1 回目が両方失敗なら、1 回目の error が出る', () => composeBoot(start('error', 3000, { error: 'x' }), [start('error', 2000, { error: 'y' }), WARM, WARM]).error, 'x');
check('合成: 1 回目は正常で、温かい 1 回(2 回目)が失敗すれば、その error が出る', () => composeBoot(COLD, [WARM, start('error', 2000, { error: 'y' }), WARM]).error, 'y');
check('合成: 温かい 1 回(3 回目)が idle でなければ、その state の error(中央値は正常でも)', () => composeBoot(COLD, [WARM, WARM, start('error', 2000)]).error, 'warm start: state error');
check('合成: 温かい 1 回が STAND-IN なら、error に STAND-IN が出る', () => composeBoot(COLD, [WARM, start('engine-idle', 11000, { standIn: true }), WARM]).error, 'warm start: STAND-IN');
check('合成: 1 回目が 60,000 ms ちょうどは遅すぎない(error null)', () => composeBoot(start('engine-idle', 60000), WARMS).error, null);
check('合成: 1 回目が 60,001 ms は遅すぎる(cold boot too slow)', () => composeBoot(start('engine-idle', 60001), WARMS).error.includes('cold boot too slow'), true);
check('合成: 1 回目の elapsedMs が null(起動できなかった)なら、coldMs は null で error は 1 回目の error', () => {
  const o = composeBoot(start('error', null, { error: 'launch failed' }), WARMS);
  return [o.coldMs, o.error];
}, [null, 'launch failed']);
check('合成: samples は温かい 3 回の elapsedMs を、測った順に出す', () => composeBoot(COLD, [start('engine-idle', 12001), start('engine-idle', 10900), start('engine-idle', 11494)]).samples, [12001, 10900, 11494]);
check('合成: elapsedMs は 3 回の中央値(12001・10900・11494 の中央は 11494)', () => composeBoot(COLD, [start('engine-idle', 12001), start('engine-idle', 10900), start('engine-idle', 11494)]).elapsedMs, 11494);
check('合成: 1 回だけ 12,500 を超えた揺れ(12573)は、中央値に出ない(11000・11200 の中央は 11200)', () => composeBoot(COLD, [start('engine-idle', 12573), start('engine-idle', 11000), start('engine-idle', 11200)]).elapsedMs, 11200);
check('合成: 中央値の run の他の項目(timelineIdle)も、その run の値', () => composeBoot(COLD, [start('engine-idle', 12573, { timelineIdle: 1 }), start('engine-idle', 11000, { timelineIdle: 2 }), start('engine-idle', 11200, { timelineIdle: 3 })]).timelineIdle, 3);

const queue = (outs, calls) => (dir) => {
  calls.push(dir);
  return Promise.resolve({ out: outs[calls.length - 1] });
};
for (const [name, outs, pick, want] of [
  ['bootSeries: 同じ bundle を 4 回起動し(1 回目は冷たい、続く 3 回は温かい)、中央値の elapsedMs・1 回目の coldMs・samples の件数を出す', [COLD, WARM, WARM, WARM], (o) => [o.elapsedMs, o.coldMs, o.samples.length], [11494, 17714, 3]],
  ['bootSeries: 1 回目が失敗しても温かい 3 回を続けて起動し、error は 1 回目のもの', [start('error', 3000, { error: 'x' }), WARM, WARM, WARM], (o) => [o.coldMs, o.error], [3000, 'x']],
  ['bootSeries: 温かい 1 回が失敗しても 4 回すべて起動し、error はその温かい 1 回のもの', [COLD, WARM, start('error', 2000, { error: 'y' }), WARM], (o) => [o.error, o.samples.length], ['y', 3]],
]) {
  const calls = [];
  try {
    const o = await bootSeries('/bundle/raw/ss-Oz', queue(outs, calls));
    ok(name, [calls.length, ...pick(o)], [4, ...want]);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}: ${e.message}`);
  }
}

check('CLI: 引数が無ければ、使い方を出して終了コード 2(Chrome は起動しない)', () => spawnSync(process.execPath, [TOOL], { encoding: 'utf8' }).status, 2);

check('POLL_MS is 100 ms to avoid 1s quantization overhead', () => POLL_MS, 100);

{
  // Deterministic fake clock/CDP: FINAL (+850ms) and afterIdle (+2500ms + second FINAL +400ms) must not inflate elapsedMs
  const mkHarness = ({ states, finalMs = 850, finalResult, navError = null, afterIdleMs = 0, afterIdleFinal = null, afterIdleThrow = null }) => {
    let clock = 1000;
    let pollIdx = 0;
    let finalCount = 0;
    const sleeps = [];
    const send = async (method) => {
      if (method === 'Page.navigate') {
        clock += 25;
        return navError ? { errorText: navError } : { frameId: '1' };
      }
      return {};
    };
    const evaluate = async (expr) => {
      if (expr.includes('timelineIdle')) {
        finalCount += 1;
        clock += finalMs;
        if (finalCount > 1 && afterIdleFinal) return afterIdleFinal;
        return finalResult;
      }
      const st = states[Math.min(pollIdx++, states.length - 1)];
      return st === null ? null : { state: st };
    };
    const wait = async (ms) => {
      sleeps.push(ms);
      clock += ms;
    };
    const afterIdle = afterIdleMs || afterIdleFinal || afterIdleThrow
      ? async () => {
          clock += afterIdleMs;
          if (afterIdleThrow) throw new Error(afterIdleThrow);
        }
      : undefined;
    return { send, evaluate, wait, now: () => clock, sleeps, afterIdle };
  };

  const r1H = mkHarness({
    states: [null, 'running', 'engine-idle'],
    finalMs: 850,
    finalResult: { state: 'engine-idle', engineKind: 'wasm', timelineIdle: 210, engineLog: ['l1', 'l2'], documentTitle: 'app', standIn: false },
  });
  const r1 = await measureBoot({ send: r1H.send, evaluate: r1H.evaluate, url: 'http://127.0.0.1:1/', now: r1H.now, wait: r1H.wait });
  ok('measureBoot: captures elapsedMs on engine-idle BEFORE FINAL (+850ms) runs and polls at POLL_MS=100', [r1.out.elapsedMs, r1.out.timelineIdle, r1.out.error, r1H.sleeps, r1.engineLog], [225, 210, null, [100, 100], ['l1', 'l2']]);

  const r2H = mkHarness({
    states: ['running', 'engine-idle'],
    finalMs: 900,
    finalResult: { state: 'engine-idle', engineKind: 'wasm', timelineIdle: 115, engineLog: ['before'], documentTitle: 'app', standIn: false },
    afterIdleMs: 2500,
    afterIdleFinal: { state: 'engine-idle', engineKind: 'wasm', timelineIdle: 115, engineLog: ['after1', 'after2'], documentTitle: 'done', standIn: false },
  });
  const r2 = await measureBoot({ send: r2H.send, evaluate: r2H.evaluate, url: 'http://127.0.0.1:1/', afterIdle: r2H.afterIdle, now: r2H.now, wait: r2H.wait });
  ok('measureBoot: afterIdle (+2500ms) and second FINAL (+900ms) do not inflate elapsedMs while updating final state/log', [r2.out.elapsedMs, r2.out.documentTitle, r2.out.error, r2.engineLog], [125, 'done', null, ['after1', 'after2']]);

  const r3H = mkHarness({
    states: ['running', 'error'],
    finalMs: 700,
    finalResult: { state: 'error', engineKind: 'wasm', timelineIdle: null, engineLog: ['boom'], documentTitle: 'app', standIn: false },
  });
  const r3 = await measureBoot({ send: r3H.send, evaluate: r3H.evaluate, url: 'http://127.0.0.1:1/', now: r3H.now, wait: r3H.wait });
  ok('measureBoot: captures elapsedMs on terminal error state before FINAL and preserves error message', [r3.out.elapsedMs, r3.out.error], [125, 'state error before the first idle']);

  const r4H = mkHarness({
    states: ['running', 'exited'],
    finalMs: 600,
    finalResult: { state: 'exited', engineKind: 'wasm', timelineIdle: 120, engineLog: ['exit'], documentTitle: 'app', standIn: false },
  });
  const r4 = await measureBoot({ send: r4H.send, evaluate: r4H.evaluate, url: 'http://127.0.0.1:1/', now: r4H.now, wait: r4H.wait });
  ok('measureBoot: captures elapsedMs on terminal exited state before FINAL', [r4.out.elapsedMs, r4.out.state, r4.out.error], [125, 'exited', null]);

  const r5H = mkHarness({
    states: ['running'],
    finalMs: 300,
    finalResult: { state: 'running', engineKind: 'wasm', timelineIdle: null, engineLog: [], documentTitle: 'app', standIn: false },
  });
  const r5 = await measureBoot({ send: r5H.send, evaluate: r5H.evaluate, url: 'http://127.0.0.1:1/', now: r5H.now, wait: r5H.wait, waitLimitMs: 250 });
  ok('measureBoot: timeout without terminal state falls back to now() - navAt', [r5.out.elapsedMs, r5.out.error.includes('within 250 ms')], [625, true]);

  const r6H = mkHarness({
    states: ['engine-idle'],
    navError: 'net::ERR_CONNECTION_REFUSED',
    finalResult: { state: 'engine-idle', engineKind: 'wasm', timelineIdle: 10, engineLog: [], documentTitle: 'app', standIn: false },
  });
  const r6 = await measureBoot({ send: r6H.send, evaluate: r6H.evaluate, url: 'http://127.0.0.1:1/', now: r6H.now, wait: r6H.wait });
  ok('measureBoot: navigate failure falls back to now() - navAt and records navigate error', [r6.out.elapsedMs, r6.out.error], [25, 'navigate: net::ERR_CONNECTION_REFUSED']);

  const r7H = mkHarness({
    states: ['engine-idle'],
    finalMs: 500,
    finalResult: { state: 'engine-idle', engineKind: 'wasm', timelineIdle: 20, engineLog: [], documentTitle: 'app', standIn: false },
    afterIdleMs: 1200,
    afterIdleThrow: 'afterIdle boom',
  });
  const r7 = await measureBoot({ send: r7H.send, evaluate: r7H.evaluate, url: 'http://127.0.0.1:1/', afterIdle: r7H.afterIdle, now: r7H.now, wait: r7H.wait });
  ok('measureBoot: afterIdle throw records error while preserving pre-FINAL elapsedMs', [r7.out.elapsedMs, r7.out.error], [25, 'afterIdle boom']);

  const r8H = mkHarness({
    states: ['error'],
    finalMs: 100,
    finalResult: {
      state: 'error', engineKind: 'signature-studio-v1', timelineIdle: null, engineLog: [], documentTitle: 'ss-engine-Oz · Signature Studio', standIn: false,
      appError: { what: 'desktop not shown: no usable WebGL2', where: 'engine worker, desk' },
      storageGate: { ok: true, status: 'granted', opfs: true, persisted: true, detail: null },
      missingFeatures: [],
      timeline: { page_script: 10, manifest_loaded: 50, error: 3100 },
      pageLogTail: ['[error] desktop not shown: no usable WebGL2 [engine worker, desk]'],
    },
  });
  const r8 = await measureBoot({ send: r8H.send, evaluate: r8H.evaluate, url: 'http://127.0.0.1:1/', cdpErrors: ['console: WebGL2 unavailable'], now: r8H.now, wait: r8H.wait });
  ok('measureBoot: preserves enriched FINAL diagnostics and cdpErrors on boot failure', [r8.out.appError.what, r8.out.storageGate.status, r8.out.missingFeatures, r8.out.timeline.error, r8.out.pageLogTail.length, r8.out.cdpErrors], ['desktop not shown: no usable WebGL2', 'granted', [], 3100, 1, ['console: WebGL2 unavailable']]);

  const r9H = mkHarness({
    states: ['engine-idle'],
    finalMs: 100,
    finalResult: { state: 'engine-idle', engineKind: 'signature-studio-v1', timelineIdle: 100, engineLog: [], documentTitle: 'app', standIn: false },
  });
  const r9 = await measureBoot({ send: r9H.send, evaluate: r9H.evaluate, url: 'http://127.0.0.1:1/', cdpErrors: ['console: benign'], now: r9H.now, wait: r9H.wait });
  ok('measureBoot: omits cdpErrors on healthy engine-idle boot', r9.out.cdpErrors === undefined, true);
}

// Chrome 159 fix & diagnostics regressions
{
  const evalFinal = (window, document) => vm.runInNewContext(FINAL, { window, document });
  const okFinal = evalFinal(
    {
      __app: {
        state: 'engine-idle', engineKind: 'signature-studio-v1', timeline: { idle: 500 },
        engineLog: () => ['line1'], pageLog: () => ['p1'], error: null,
        storageGate: { ok: true, status: 'granted' }, features: { missing: [] },
      },
    },
    { title: 'Signature Studio', body: { innerText: 'ready' } },
  );
  ok('FINAL: healthy engine-idle keeps compact base schema without failure-only fields', [okFinal.state, okFinal.appError === undefined, okFinal.pageLogTail === undefined], ['engine-idle', true, true]);

  const errFinal = evalFinal(
    {
      __app: {
        state: 'error', engineKind: 'signature-studio-v1', timeline: { page_script: 1, error: 3200 },
        engineLog: () => [], pageLog: () => Array.from({ length: 25 }, (_, i) => `log-${i}`),
        error: { what: 'no usable WebGL2', where: 'engine worker, desk' },
        storageGate: { ok: true, status: 'granted', opfs: true, persisted: true, detail: null },
        features: { missing: [{ name: 'JSPI' }] },
      },
    },
    { title: 'ss-engine-Oz · Signature Studio', body: { innerText: 'err' } },
  );
  ok('FINAL: error state captures appError, storageGate, missingFeatures, timeline, and last 20 pageLog lines', [
    errFinal.appError.what, errFinal.storageGate.status, errFinal.missingFeatures, errFinal.timeline.error,
    errFinal.pageLogTail.length, errFinal.pageLogTail[0], errFinal.pageLogTail[19],
  ], ['no usable WebGL2', 'granted', ['JSPI'], 3200, 20, 'log-5', 'log-24']);

  const emptyFinal = evalFinal({}, { title: '', body: null });
  ok('FINAL: safe when window.__app is unset and document.body is null', [emptyFinal.state, emptyFinal.standIn, emptyFinal.appError, emptyFinal.storageGate, emptyFinal.missingFeatures, emptyFinal.pageLogTail], [null, false, null, null, null, null]);

  ok('formatCdpError: formats exceptionThrown, error Log.entryAdded, and error consoleAPICalled for matching session only', [
    formatCdpError({ sessionId: 's1', method: 'Runtime.exceptionThrown', params: { exceptionDetails: { exception: { description: 'ReferenceError: x' } } } }, 's1'),
    formatCdpError({ sessionId: 's1', method: 'Log.entryAdded', params: { entry: { level: 'error', source: 'rendering', text: 'WebGL failed' } } }, 's1'),
    formatCdpError({ sessionId: 's1', method: 'Log.entryAdded', params: { entry: { level: 'warning', source: 'rendering', text: 'warn' } } }, 's1'),
    formatCdpError({ sessionId: 's1', method: 'Runtime.consoleAPICalled', params: { type: 'error', args: [{ value: 'gl' }, { description: 'null' }] } }, 's1'),
    formatCdpError({ sessionId: 'other', method: 'Runtime.exceptionThrown', params: { exceptionDetails: { text: 'ignored' } } }, 's1'),
  ], ['exception: ReferenceError: x', 'log(rendering): WebGL failed', null, 'console: gl null', null]);

  const composed = composeBoot(
    start('error', 3100, { error: 'state error before the first idle', appError: { what: 'no WebGL2', where: 'desk' }, cdpErrors: ['console: gl null'] }),
    WARMS,
  );
  ok('composeBoot: surfaces failing cold diagnostics even when median warm succeeded', [composed.error, composed.appError.what, composed.cdpErrors], ['state error before the first idle', 'no WebGL2', ['console: gl null']]);

  const { launchChrome, Cdp } = await import(pathToFileURL(path.join(ROOT, 'tools/boot-check/cdp.mjs')).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'boot-bundle-spec-'));
  let fakeChrome = null;
  try {
    const argsFile = path.join(tmp, 'argv.json');
    const fakeBin = path.join(tmp, 'fake-chrome.mjs');
    fs.writeFileSync(fakeBin, `#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
const port = Number(process.argv.find((a) => a.startsWith('--remote-debugging-port=')).split('=')[1]);
const srv = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ Browser: 'FakeChrome/159.0', webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/fake' }));
});
srv.listen(port, '127.0.0.1');
`, { mode: 0o755 });
    fakeChrome = await launchChrome({ profile: path.join(tmp, 'prof'), chromeBin: fakeBin, launchTimeoutMs: 5000, requestTimeoutMs: 1000 });
    const spawnedArgs = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    ok('launchChrome: actually passes --enable-unsafe-swiftshader and --disable-gpu to the spawned Chrome process', [
      fakeChrome.args.includes('--enable-unsafe-swiftshader'),
      spawnedArgs.includes('--enable-unsafe-swiftshader'),
      spawnedArgs.includes('--disable-gpu'),
    ], [true, true, true]);
  } finally {
    if (fakeChrome) try { fakeChrome.proc.kill('SIGKILL'); } catch { /* gone */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  let closedErr = null;
  try {
    await Cdp.prototype.send.call({ closed: true, ws: { readyState: 3 }, nextId: 1, pending: new Map() }, 'Target.closeTarget', { targetId: 't1' });
  } catch (e) {
    closedErr = e.message;
  }
  ok('Cdp.send: rejects immediately on a closed socket instead of hanging', closedErr, 'ws closed');

  const bbSrc = fs.readFileSync(TOOL, 'utf8');
  ok('Chrome 159 harness: boot-bundle.mjs drops redundant OTR createBrowserContext and bounds Target.closeTarget cleanup',
    !/Target\.createBrowserContext|Target\.disposeBrowserContext/.test(bbSrc) &&
    /Browser\.setPermission/.test(bbSrc) &&
    /persistent-storage/.test(bbSrc) &&
    /timed\(cdp\.send\('Target\.closeTarget'/.test(bbSrc),
    true);
}

// stageAssets: flat files + recursive nested directories in rawDir and brDir
{
  const { stageAssets } = await import(pathToFileURL(path.join(ROOT, 'tools/boot-check/stage-assets.mjs')).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-assets-spec-'));
  try {
    const bundle = 'ss-Oz';
    const rawDir = path.join(tmp, 'raw', bundle);
    const brDir = path.join(tmp, 'br', bundle);
    const assets = path.join(tmp, 'staged-assets');

    fs.mkdirSync(path.join(rawDir, 'vfs', 'chunks'), { recursive: true });
    fs.mkdirSync(path.join(rawDir, 'raw-only'), { recursive: true });
    fs.mkdirSync(path.join(brDir, 'vfs', 'chunks'), { recursive: true });
    fs.mkdirSync(path.join(brDir, 'br-only', 'deep'), { recursive: true });

    const manifestJson = JSON.stringify({ schema: 1, bundle: { name: bundle, version: 'test' } });
    fs.writeFileSync(path.join(rawDir, 'manifest.json'), manifestJson);
    fs.writeFileSync(path.join(rawDir, 'build-stats.json'), '{"ok":true}');
    fs.writeFileSync(path.join(rawDir, 'vfs', 'index.bin'), 'raw-index');
    fs.writeFileSync(path.join(rawDir, 'vfs', 'chunks', 'abc.chk'), 'raw-chunk-abc');
    fs.writeFileSync(path.join(rawDir, 'raw-only', 'meta.txt'), 'raw-only-meta');
    fs.symlinkSync(rawDir, path.join(rawDir, 'vfs', 'cycle-link'));

    fs.writeFileSync(path.join(brDir, 'engine.wasm'), 'br-wasm');
    fs.writeFileSync(path.join(brDir, 'vfs', 'index.bin'), 'br-index');
    fs.writeFileSync(path.join(brDir, 'vfs', 'chunks', 'def.chk'), 'br-chunk-def');
    fs.writeFileSync(path.join(brDir, 'br-only', 'deep', 'item.bin'), 'br-deep-item');
    fs.symlinkSync(brDir, path.join(brDir, 'cycle-link'));

    const stagedDir = stageAssets({ rawDir, brDir, assets, bundle });
    ok('stageAssets: returns assets/<bundle> path', stagedDir, path.join(assets, bundle));
    ok('stageAssets: copies top-level manifest.json as a regular file', [
      fs.lstatSync(path.join(assets, 'manifest.json')).isFile(),
      fs.lstatSync(path.join(assets, 'manifest.json')).isSymbolicLink(),
      fs.readFileSync(path.join(assets, 'manifest.json'), 'utf8'),
    ], [true, false, manifestJson]);

    ok('stageAssets: symlinks top-level raw and br files', [
      fs.lstatSync(path.join(stagedDir, 'manifest.json')).isSymbolicLink(),
      fs.lstatSync(path.join(stagedDir, 'build-stats.json')).isSymbolicLink(),
      fs.lstatSync(path.join(stagedDir, 'engine.wasm.br')).isSymbolicLink(),
      fs.readFileSync(path.join(stagedDir, 'build-stats.json'), 'utf8'),
      fs.readFileSync(path.join(stagedDir, 'engine.wasm.br'), 'utf8'),
    ], [true, true, true, '{"ok":true}', 'br-wasm']);

    ok('stageAssets: creates real nested directories without colliding when shared by rawDir and brDir', [
      fs.lstatSync(path.join(stagedDir, 'vfs')).isDirectory(),
      fs.lstatSync(path.join(stagedDir, 'vfs')).isSymbolicLink(),
      fs.lstatSync(path.join(stagedDir, 'vfs', 'chunks')).isDirectory(),
      fs.lstatSync(path.join(stagedDir, 'vfs', 'chunks')).isSymbolicLink(),
    ], [true, false, true, false]);

    ok('stageAssets: recursively stages nested raw files as <rel> and nested br files as <rel>.br', [
      fs.lstatSync(path.join(stagedDir, 'vfs', 'index.bin')).isSymbolicLink(),
      fs.lstatSync(path.join(stagedDir, 'vfs', 'index.bin.br')).isSymbolicLink(),
      fs.lstatSync(path.join(stagedDir, 'vfs', 'chunks', 'abc.chk')).isSymbolicLink(),
      fs.lstatSync(path.join(stagedDir, 'vfs', 'chunks', 'def.chk.br')).isSymbolicLink(),
      fs.lstatSync(path.join(stagedDir, 'raw-only', 'meta.txt')).isSymbolicLink(),
      fs.lstatSync(path.join(stagedDir, 'br-only', 'deep', 'item.bin.br')).isSymbolicLink(),
      fs.readFileSync(path.join(stagedDir, 'vfs', 'index.bin'), 'utf8'),
      fs.readFileSync(path.join(stagedDir, 'vfs', 'index.bin.br'), 'utf8'),
      fs.readFileSync(path.join(stagedDir, 'vfs', 'chunks', 'abc.chk'), 'utf8'),
      fs.readFileSync(path.join(stagedDir, 'vfs', 'chunks', 'def.chk.br'), 'utf8'),
      fs.readFileSync(path.join(stagedDir, 'raw-only', 'meta.txt'), 'utf8'),
      fs.readFileSync(path.join(stagedDir, 'br-only', 'deep', 'item.bin.br'), 'utf8'),
    ], [
      true, true, true, true, true, true,
      'raw-index', 'br-index', 'raw-chunk-abc', 'br-chunk-def', 'raw-only-meta', 'br-deep-item',
    ]);

    ok('stageAssets: skips symlink entries to avoid cyclic recursion', [
      fs.existsSync(path.join(stagedDir, 'vfs', 'cycle-link')),
      fs.existsSync(path.join(stagedDir, 'cycle-link.br')),
    ], [false, false]);

    // Relative input paths produce valid absolute symlinks inside nested subdirectories
    const relAssets = path.join(tmp, 'staged-relative');
    const relStaged = stageAssets({
      rawDir: path.relative(process.cwd(), rawDir),
      brDir: path.relative(process.cwd(), brDir),
      assets: relAssets,
      bundle,
    });
    ok('stageAssets: resolves relative rawDir/brDir to absolute symlink targets at nested depth', [
      path.isAbsolute(fs.readlinkSync(path.join(relStaged, 'vfs', 'chunks', 'abc.chk'))),
      path.isAbsolute(fs.readlinkSync(path.join(relStaged, 'vfs', 'chunks', 'def.chk.br'))),
      fs.readFileSync(path.join(relStaged, 'vfs', 'chunks', 'abc.chk'), 'utf8'),
      fs.readFileSync(path.join(relStaged, 'vfs', 'chunks', 'def.chk.br'), 'utf8'),
    ], [true, true, 'raw-chunk-abc', 'br-chunk-def']);

    // Missing brDir throws expected error
    let missingErr = null;
    try {
      stageAssets({ rawDir, brDir: path.join(tmp, 'missing-br'), assets: path.join(tmp, 'missing-out'), bundle });
    } catch (e) {
      missingErr = e.message;
    }
    ok('stageAssets: throws clear error when brDir is absent',
      typeof missingErr === 'string' && missingErr.includes('the brotli directory of the bundle must be next to raw/'),
      true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log(failed === 0 ? 'all passed' : `${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
