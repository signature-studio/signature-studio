// Wave 37d (T-09): Save/export write scoping, fail-closed extension checking, and .flp reload structural verification.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  capturePageLogBaseline,
  compareFlpStructure,
  diffSavedFiles,
  inspectFlpBuffer,
  pageLogLength,
  pageWrites,
  parsePageWriteName,
  readProjectSnapshot,
  readSavedBytes,
  savedFiles,
  slicePageLogSince,
  verifyReloadedProject,
  waitOpened,
  writeAndWait,
  writtenCase,
} from '../lib/file.mjs';
import {
  CHAN_TYPE_GENERATOR,
  encodeFlp,
  EV_CHAN_TYPE,
  EV_INSERT_NAME,
  EV_NEW_CHAN,
  EV_NEW_PLUGIN,
  EV_PLUGIN_NAME,
  EV_SLOT,
  nameData,
  PLUGIN_KIND_NATIVE,
} from '../../plugin-run/flp.mjs';

const FAST_OPTS = { ms: 25, pollMs: 5, settleMs: 0 };

function makeFlp({ channels = 2, generator = 'Sytrus', insert = 'Fruity Delay 3', noteBytes = 48 } = {}) {
  const head = Buffer.alloc(22);
  head.write('FLhd', 0, 'latin1');
  head.writeUInt32LE(6, 4);
  head.writeInt16LE(0, 8);
  head.writeUInt16LE(channels, 10);
  head.writeUInt16LE(96, 12);
  head.write('FLdt', 14, 'latin1');
  head.writeUInt32LE(0, 18);

  const nativeDesc = Buffer.alloc(52);
  nativeDesc.writeUInt32LE(PLUGIN_KIND_NATIVE, 8);

  const events = [];
  for (let i = 0; i < channels; i++) {
    events.push({ id: EV_NEW_CHAN, data: Buffer.from([i, 0]) });
    if (i === 0 && generator) {
      events.push({ id: EV_CHAN_TYPE, data: Buffer.from([CHAN_TYPE_GENERATOR]) });
      events.push({ id: EV_PLUGIN_NAME, data: nameData(generator) });
      events.push({ id: EV_NEW_PLUGIN, data: nativeDesc });
    }
  }
  if (noteBytes > 0) {
    events.push({ id: 224, data: Buffer.alloc(noteBytes, 0x2a) });
  }
  if (insert) {
    events.push({ id: EV_INSERT_NAME, data: nameData('Master') });
    events.push({ id: EV_SLOT, data: Buffer.from([0, 0, 0, 0]) });
    events.push({ id: EV_PLUGIN_NAME, data: nameData(insert) });
    events.push({ id: EV_NEW_PLUGIN, data: nativeDesc });
  }
  return encodeFlp({ head, events, tail: Buffer.alloc(0) });
}

function makeMockGuest({
  pageLog = [],
  engineLog = [],
  saved = [],
  state = 'engine-idle',
  title = 'NewStuff.flp - FL Studio',
  windows = [{ lid: 1, cls: 'TFruityLoopsMainForm', title: 'NewStuff.flp - FL Studio' }],
  opfsFiles = new Map(),
  guestTextLines = [],
} = {}) {
  const model = {
    pageLog: [...pageLog],
    engineLog: [...engineLog],
    saved: [...saved],
    state,
    title,
    windows: windows.map((w) => ({ ...w })),
    opfsFiles,
    guestTextLines: [...guestTextLines],
  };

  const formatDump = () =>
    model.windows
      .map((w) => `lid ${w.lid} at (0, 0) 1920x1080 class "${w.cls}" title "${w.title}"`)
      .join('\n');

  const win = {
    __app: {
      pageLog: () => model.pageLog,
      engineLog: () => model.engineLog,
      saved: model.saved,
      deskDumpBase64: async () => ({ windows: formatDump() }),
      guestText: () => ({ memBytes: 1024, best: { lines: model.guestTextLines, marker: '', enc: 'utf16le', offset: 0 }, near: [] }),
      readSaved: async (opfsPath) => {
        const buf = model.opfsFiles.get(opfsPath);
        if (!buf) throw new Error(`missing opfs file: ${opfsPath}`);
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      },
    },
  };

  const nav = {
    storage: {
      getDirectory: async () => {
        const makeDir = (prefix) => ({
          getDirectoryHandle: async (part) => makeDir(prefix ? `${prefix}/${part}` : part),
          getFileHandle: async (name) => {
            const key = prefix ? `${prefix}/${name}` : name;
            const buf = model.opfsFiles.get(key) ?? model.opfsFiles.get(`/${key}`);
            if (!buf) throw new Error(`not found: ${key}`);
            return {
              getFile: async () => ({
                arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
              }),
            };
          },
        });
        return makeDir('');
      },
    },
  };

  const guest = {
    model,
    async ev(expr) {
      const fn = new Function('window', 'navigator', `return (${expr});`);
      return await fn(win, nav);
    },
    async windows() {
      return model.windows.map((w) => ({ lid: w.lid, x: 0, y: 0, w: 1920, h: 1080, cls: w.cls, title: w.title }));
    },
    async state() {
      return { state: model.state, title: model.title };
    },
    async focusDesktop() {},
    async escape() {
      model.windows = model.windows.filter((w) => w.cls !== 'TInAppShopForm');
    },
  };
  return { guest, model };
}

test('pageWrites slices from fromIndex and ignores stale pre-action write lines', async () => {
  const { guest, model } = makeMockGuest({
    pageLog: [
      '[info] boot complete',
      '[info] the engine finished writing a file "earlier.flp" (4096 bytes)',
      '[info] idle',
    ],
  });
  const start = await pageLogLength(guest);
  assert.equal(start, 3);
  assert.deepEqual(await pageWrites(guest, start), []);

  // Default fromIndex=0 returns all matching lines; negative/null/NaN fail closed to []
  const all = await pageWrites(guest);
  assert.equal(all.length, 1);
  assert.equal(all[0].size, 4096);
  assert.equal(all[0].name, 'earlier.flp');
  assert.deepEqual(await pageWrites(guest, -5), []);
  assert.deepEqual(await pageWrites(guest, null), []);
  assert.deepEqual(await pageWrites(guest, Number.NaN), []);

  // Fresh post-baseline write line is returned while earlier line stays excluded
  model.pageLog.push('[info] the engine finished writing a file "fresh.wav" (88200 bytes)');
  const fresh = await pageWrites(guest, start);
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].size, 88200);
  assert.equal(fresh[0].name, 'fresh.wav');
});

test('parsePageWriteName extracts quoted/unquoted basenames and returns null when no filename exists', () => {
  assert.equal(
    parsePageWriteName('[info] the engine finished writing a file (1234 bytes) to the place the person chose in the file window'),
    null,
  );
  assert.equal(
    parsePageWriteName('[info] the engine finished writing a file it was asked to save (1234 bytes); it is listed under "Files the engine wrote"'),
    null,
  );
  assert.equal(
    parsePageWriteName('[info] the engine finished writing a file "My Song.flp" (2048 bytes)'),
    'My Song.flp',
  );
  assert.equal(
    parsePageWriteName("[info] the engine finished writing a file 'C:\\Users\\user\\Documents\\Mix 01.wav' (44100 bytes)"),
    'Mix 01.wav',
  );
  assert.equal(
    parsePageWriteName('[info] the engine finished writing a file /Projects/track_1.flac (9999 bytes)'),
    'track_1.flac',
  );
  assert.equal(
    parsePageWriteName('[info] the engine finished writing a file (512 bytes) in 1.2s (e.g. cached)'),
    null,
  );
});

test('diffSavedFiles detects newly appended files and in-place timestamp overwrites while ignoring stale entries', () => {
  const stale = [{ name: 'NewStuff.flp', guestPath: 'C:\\Projects\\NewStuff.flp', size: 5000, at: 1000, opfsPath: null }];

  assert.deepEqual(diffSavedFiles(stale, [{ ...stale[0] }]), []);

  const overwritten = [{ ...stale[0], at: 2000 }];
  const diffOverwrite = diffSavedFiles(stale, overwritten);
  assert.equal(diffOverwrite.length, 1);
  assert.equal(diffOverwrite[0].at, 2000);

  const appended = [
    { ...stale[0] },
    { name: 'export.wav', guestPath: 'C:\\Exports\\export.wav', size: 44100, at: 2500, opfsPath: '/Exports/export.wav' },
  ];
  const diffAppend = diffSavedFiles(stale, appended);
  assert.equal(diffAppend.length, 1);
  assert.equal(diffAppend[0].name, 'export.wav');
});

test('writeAndWait captures baseline before action and returns only post-action saved entries and pageWrites', async () => {
  const { guest, model } = makeMockGuest({
    pageLog: [
      '[info] the engine finished writing a file "stale.flp" (1024 bytes)',
    ],
    saved: [
      { name: 'stale.flp', guestPath: 'C:\\stale.flp', size: 1024, at: 1000, opfsPath: null },
    ],
  });

  // Action writes nothing -> both saved and pageWrites MUST be empty
  const noop = await writeAndWait({ guest }, async () => 'noop', 20, { pollMs: 5, settleMs: 0 });
  assert.equal(noop.pageLogStart, 1);
  assert.deepEqual(noop.saved, []);
  assert.deepEqual(noop.pageWrites, []);

  // Action overwrites stale.flp in place with a newer timestamp and logs a fresh write
  const resaved = await writeAndWait(
    { guest },
    async () => {
      model.saved[0] = { name: 'stale.flp', guestPath: 'C:\\stale.flp', size: 1024, at: 2000, opfsPath: '/Projects/stale.flp' };
      model.pageLog.push('[info] the engine finished writing a file "stale.flp" (1024 bytes)');
      return 'ctrl-s';
    },
    20,
    { pollMs: 5, settleMs: 0 },
  );
  assert.equal(resaved.saved.length, 1);
  assert.equal(resaved.saved[0].at, 2000);
  assert.equal(resaved.saved[0].opfsPath, '/Projects/stale.flp');
  assert.equal(resaved.pageWrites.length, 1);
  assert.equal(resaved.pageWrites[0].name, 'stale.flp');
});

test('writtenCase ignores stale pre-action pageLog/saved writes and fails when action writes nothing', async () => {
  const { guest } = makeMockGuest({
    pageLog: [
      '[info] the engine finished writing a file "earlier.flp" (9000 bytes)',
      '[info] the engine finished writing a file it was asked to save (9000 bytes); it is listed under "Files the engine wrote"',
    ],
    saved: [
      { name: 'earlier.flp', guestPath: 'C:\\earlier.flp', size: 9000, at: 1000, opfsPath: null },
    ],
  });

  const r = await writtenCase({ guest }, async () => 'ctrl-s', '.flp', FAST_OPTS);
  assert.equal(r.ok, false);
  assert.equal(r.file, null);
  assert.deepEqual(r.saved, []);
  assert.deepEqual(r.pageWrites, []);
});

test('writtenCase accepts fresh post-action saved writes and rejects extension mismatch or 0-byte writes', async () => {
  const { guest, model } = makeMockGuest();

  const good = await writtenCase(
    { guest },
    async () => {
      model.saved.push({ name: 'NewStuff.FLP', guestPath: 'C:\\NewStuff.FLP', size: 4096, at: 1000, opfsPath: null });
      return 'ctrl-s';
    },
    '.flp',
    FAST_OPTS,
  );
  assert.equal(good.ok, true);
  assert.equal(good.file.name, 'NewStuff.FLP');
  assert.equal(good.file.size, 4096);

  const wrongExt = await writtenCase(
    { guest },
    async () => {
      model.saved.push({ name: 'render.mp3', guestPath: 'C:\\render.mp3', size: 4096, at: 2000, opfsPath: null });
      return 'export-wav';
    },
    '.wav',
    FAST_OPTS,
  );
  assert.equal(wrongExt.ok, false);

  const zeroBytes = await writtenCase(
    { guest },
    async () => {
      model.saved.push({ name: 'empty.wav', guestPath: 'C:\\empty.wav', size: 0, at: 3000, opfsPath: null });
      return 'export-wav';
    },
    '.wav',
    FAST_OPTS,
  );
  assert.equal(zeroBytes.ok, false);
});

test('writtenCase enforces extension validation on pageLog-only fallback (no r.saved.length === 0 bypass)', async () => {
  const { guest, model } = makeMockGuest();

  // 1) Fresh pageLog-only line with matching extension -> ok: true
  const matched = await writtenCase(
    { guest },
    async () => {
      model.pageLog.push('[info] the engine finished writing a file "bounce.wav" (44100 bytes)');
      return 'export-wav';
    },
    '.wav',
    FAST_OPTS,
  );
  assert.equal(matched.ok, true);
  assert.equal(matched.file.name, 'bounce.wav');
  assert.equal(matched.file.size, 44100);

  // 2) Fresh pageLog-only line with WRONG extension -> ok: false (previously bypassed!)
  const mismatch = await writtenCase(
    { guest },
    async () => {
      model.pageLog.push('[info] the engine finished writing a file "bounce.mp3" (44100 bytes)');
      return 'export-wav';
    },
    '.wav',
    FAST_OPTS,
  );
  assert.equal(mismatch.ok, false);

  // 3) Fresh pageLog-only line WITHOUT filename (real main.ts format) -> fails closed when ext !== null
  const unnamedStrict = await writtenCase(
    { guest },
    async () => {
      model.pageLog.push('[info] the engine finished writing a file (44100 bytes) to the place the person chose in the file window');
      return 'export-wav';
    },
    '.wav',
    FAST_OPTS,
  );
  assert.equal(unnamedStrict.ok, false);

  // 4) Same unnamed fresh pageLog-only line when ext === null (any extension allowed) -> ok: true
  const unnamedAny = await writtenCase(
    { guest },
    async () => {
      model.pageLog.push('[info] the engine finished writing a file it was asked to save (44100 bytes); it is listed under "Files the engine wrote"');
      return 'export-last';
    },
    null,
    FAST_OPTS,
  );
  assert.equal(unnamedAny.ok, true);
  assert.equal(unnamedAny.file.size, 44100);

  // 5) Action throwing an error fails closed even if logs were written before throw
  const threw = await writtenCase(
    { guest },
    async () => {
      model.pageLog.push('[info] the engine finished writing a file "partial.flp" (128 bytes)');
      throw new Error('save dialog failed');
    },
    '.flp',
    FAST_OPTS,
  );
  assert.equal(threw.ok, false);
});

test('inspectFlpBuffer and compareFlpStructure validate FLhd/FLdt chunks and detect structural drift', () => {
  const flpA = makeFlp({ channels: 3, generator: 'Sytrus', insert: 'Fruity Delay 3', noteBytes: 72 });
  const flpSame = makeFlp({ channels: 3, generator: 'Sytrus', insert: 'Fruity Delay 3', noteBytes: 72 });
  const flpDiffChan = makeFlp({ channels: 1, generator: 'Sytrus', insert: 'Fruity Delay 3', noteBytes: 72 });
  const flpDiffPlugin = makeFlp({ channels: 3, generator: 'Harmor', insert: 'Fruity Delay 3', noteBytes: 72 });
  const flpNoNotes = makeFlp({ channels: 3, generator: 'Sytrus', insert: 'Fruity Delay 3', noteBytes: 0 });

  const infoA = inspectFlpBuffer(flpA);
  assert.equal(infoA.valid, true);
  assert.equal(infoA.magic, 'FLhd');
  assert.equal(infoA.channels, 3);
  assert.equal(infoA.noteBlocks, 1);
  assert.equal(infoA.noteBytes, 72);
  assert.deepEqual(infoA.generatorPlugins, ['Sytrus']);
  assert.deepEqual(infoA.insertPlugins, ['Fruity Delay 3']);

  assert.equal(compareFlpStructure(infoA, inspectFlpBuffer(flpSame)).ok, true);

  const cmpChan = compareFlpStructure(infoA, inspectFlpBuffer(flpDiffChan));
  assert.equal(cmpChan.ok, false);
  assert.match(cmpChan.diffs.join('; '), /channels: expected 3, got 1/);

  const cmpPlug = compareFlpStructure(infoA, inspectFlpBuffer(flpDiffPlugin));
  assert.equal(cmpPlug.ok, false);
  assert.match(cmpPlug.diffs.join('; '), /plugins:/);

  const cmpNotes = compareFlpStructure(infoA, inspectFlpBuffer(flpNoNotes));
  assert.equal(cmpNotes.ok, false);
  assert.match(cmpNotes.diffs.join('; '), /noteBytes: expected 72, got 0/);

  assert.equal(inspectFlpBuffer(null).valid, false);
  assert.equal(inspectFlpBuffer(Buffer.from('NOT_FLP_DATA_123456')).valid, false);
  assert.equal(inspectFlpBuffer(Buffer.from('FLhd\x06\x00\x00\x00')).valid, false);
});

test('readSavedBytes reads only from opfsPath and fails closed when opfsPath is null (no guestPath source-file fallback)', async () => {
  const flp = makeFlp();
  const opfsFiles = new Map([
    ['/Projects/a.flp', flp],
    ['Users/user/Documents/b.flp', flp],
  ]);
  const { guest } = makeMockGuest({ opfsFiles });

  const fromOpfs = await readSavedBytes(guest, { opfsPath: '/Projects/a.flp', guestPath: null });
  assert.deepEqual(fromOpfs, flp);

  // Even if the uploaded pre-save demo exists at guestPath in OPFS, opfsPath === null MUST return null (fail closed)
  const noOpfsPath = await readSavedBytes(guest, { opfsPath: null, guestPath: 'C:\\Users\\user\\Documents\\b.flp' });
  assert.equal(noOpfsPath, null);

  assert.equal(await readSavedBytes(guest, { opfsPath: '/Projects/missing.flp', guestPath: null }), null);
});

test('verifyReloadedProject validates saved .flp structure and post-reload persistence, failing closed on corruption or mismatch', async () => {
  const flpBuf = makeFlp({ channels: 2, generator: 'Sytrus', insert: 'Fruity Delay 3', noteBytes: 48 });
  const opfsFiles = new Map([['/Projects/NewStuff.flp', flpBuf]]);
  const { guest, model } = makeMockGuest({
    title: 'NewStuff.flp - FL Studio',
    windows: [{ lid: 1, cls: 'TFruityLoopsMainForm', title: 'NewStuff.flp - FL Studio' }],
    opfsFiles,
    guestTextLines: ['NewStuff.flp'],
  });

  const before = await readProjectSnapshot(guest, { flp: inspectFlpBuffer(flpBuf) });
  assert.equal(before.hasMainForm, true);
  assert.equal(before.title, 'NewStuff.flp - FL Studio');

  const savedFile = { name: 'NewStuff.flp', guestPath: 'C:\\Projects\\NewStuff.flp', size: flpBuf.length, opfsPath: '/Projects/NewStuff.flp' };

  // 1) Default behavior requires guest memory match (checkGuestText defaults to true) + valid opfsPath .flp matching structure
  const okRes = await verifyReloadedProject({ guest }, savedFile, before, {
    reload: async () => ({ opened: true, state: 'engine-idle', title: model.title }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.flp.valid, true);
  assert.equal(okRes.structure.ok, true);
  assert.equal(okRes.guestTextLines, 1);

  // 2) Missing opfsPath (e.g. addDownload path) fails closed even if guestPath exists in OPFS
  const missingOpfsRes = await verifyReloadedProject(
    { guest },
    { name: 'NewStuff.flp', guestPath: 'C:\\Projects\\NewStuff.flp', size: flpBuf.length, opfsPath: null },
    before,
    { reload: async () => ({ opened: true, state: 'engine-idle', title: 'NewStuff.flp - FL Studio' }) },
  );
  assert.equal(missingOpfsRes.ok, false);
  assert.match(missingOpfsRes.reasons.join('; '), /missing \.flp bytes/);

  // 3) Corrupted saved .flp header -> fails closed
  const badMagicRes = await verifyReloadedProject({ guest }, savedFile, before, {
    flpBytes: Buffer.from('CORRUPT_HEADER_BYTES_123456'),
    reload: async () => ({ opened: true, state: 'engine-idle', title: model.title }),
  });
  assert.equal(badMagicRes.ok, false);
  assert.match(badMagicRes.reasons.join('; '), /invalid FLhd header/);

  // 4) Matching window title alone MUST NOT bypass guest-memory requirement (0 lines -> fail closed!)
  model.title = 'NewStuff.flp - FL Studio';
  model.windows = [{ lid: 1, cls: 'TFruityLoopsMainForm', title: 'NewStuff.flp - FL Studio' }];
  model.guestTextLines = [];
  const guestTextMissing = await verifyReloadedProject({ guest }, savedFile, before, {
    requireStructureComparison: true,
    reload: async () => ({ opened: true, state: 'engine-idle', title: model.title }),
  });
  assert.equal(guestTextMissing.ok, false);
  assert.match(guestTextMissing.reasons.join('; '), /not found in guest memory/);

  // 5) With guestTextLines > 0 (persist() boots default project while guestText confirms persisted name) -> passes
  model.title = 'Untitled - FL Studio';
  model.windows = [{ lid: 1, cls: 'TFruityLoopsMainForm', title: 'Untitled - FL Studio' }];
  model.guestTextLines = ['NewStuff.flp'];
  const guestTextRes = await verifyReloadedProject({ guest }, savedFile, before, {
    requireStructureComparison: true,
    reload: async () => ({ opened: true, state: 'engine-idle', title: model.title }),
  });
  assert.equal(guestTextRes.ok, true);
  assert.equal(guestTextRes.guestTextLines, 1);

  // 6) Strict reloaded.opened === true check rejects undefined, null, and false
  for (const badOpened of [undefined, null, false]) {
    const res = await verifyReloadedProject({ guest }, savedFile, before, {
      requireStructureComparison: true,
      reload: async () => ({ opened: badOpened, state: 'engine-idle', title: model.title }),
    });
    assert.equal(res.ok, false, `expected reload.opened=${String(badOpened)} to fail closed`);
    assert.match(res.reasons.join('; '), /reload did not open/);
  }

  // 7) Missing or invalid structural baseline MUST fail closed (never silently skip compareFlpStructure)
  const invalidBaselineSnap = await readProjectSnapshot(guest, { flp: { valid: false, reason: 'missing source demo' } });
  const badBaseRes = await verifyReloadedProject({ guest }, savedFile, invalidBaselineSnap, {
    requireStructureComparison: true,
    reload: async () => ({ opened: true, state: 'engine-idle', title: model.title }),
  });
  assert.equal(badBaseRes.ok, false);
  assert.match(badBaseRes.reasons.join('; '), /expected \.flp invalid: missing source demo/);

  const nullBaseRes = await verifyReloadedProject({ guest }, savedFile, null, {
    requireStructureComparison: true,
    reload: async () => ({ opened: true, state: 'engine-idle', title: model.title }),
  });
  assert.equal(nullBaseRes.ok, false);
  assert.match(nullBaseRes.reasons.join('; '), /expected \.flp invalid: missing/);

  // 8) Verify savedFiles returns at + opfsPath fields cleanly
  model.saved.push({ name: 'NewStuff.flp', guestPath: 'C:\\NewStuff.flp', size: flpBuf.length, at: 5555, opfsPath: '/Projects/NewStuff.flp' });
  const listed = await savedFiles(guest);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].at, 5555);
  assert.equal(listed[0].opfsPath, '/Projects/NewStuff.flp');
});

test('failed pageLog baseline capture fails closed (stale pre-action writes are never admitted)', async () => {
  const { guest, model } = makeMockGuest({
    pageLog: [
      '[info] the engine finished writing a file it was asked to save (8192 bytes); it is listed under "Files the engine wrote"',
    ],
  });
  const baseEv = guest.ev.bind(guest);
  let failPageLogReads = true;
  guest.ev = async (expr) => {
    if (failPageLogReads && expr.includes('pageLog')) {
      throw new Error('transient CDP evaluate failure on pageLog');
    }
    return baseEv(expr);
  };

  // Both baseline helpers return null (not 0 / empty baseline) when evaluation throws
  assert.equal(await capturePageLogBaseline(guest), null);
  assert.equal(await pageLogLength(guest), null);
  assert.deepEqual(slicePageLogSince(model.pageLog, null), []);

  // Simulate transient failure ONLY during pre-action baseline capture; after action, pageLog() recovers with stale entry
  let actionRan = false;
  guest.ev = async (expr) => {
    if (!actionRan && expr.includes('pageLog')) {
      throw new Error('pre-action pageLog read failed');
    }
    return baseEv(expr);
  };
  const r = await writtenCase(
    { guest },
    async () => {
      actionRan = true;
      return 'export-last';
    },
    null,
    FAST_OPTS,
  );
  assert.equal(r.ok, false);
  assert.equal(r.file, null);
  assert.deepEqual(r.pageWrites, []);
});

test('pageLog baseline stays accurate across PAGE_LOG_LIMIT (5000) front-splicing rollover', async () => {
  const PAGE_LOG_LIMIT = 5000;
  const fullLog = Array.from({ length: PAGE_LOG_LIMIT }, (_, i) =>
    i === 4999
      ? '[info] the engine finished writing a file it was asked to save (1024 bytes); it is listed under "Files the engine wrote"'
      : `[info] pre-action line ${i}`,
  );
  const { guest, model } = makeMockGuest({ pageLog: fullLog });
  const pushBounded = (line) => {
    model.pageLog.push(line);
    if (model.pageLog.length > PAGE_LOG_LIMIT) {
      model.pageLog.splice(0, model.pageLog.length - PAGE_LOG_LIMIT);
    }
  };

  // 1) At the 5000-line cap, if action writes nothing, stale line at index 4999 is ignored
  const base0 = await capturePageLogBaseline(guest);
  assert.equal(base0.length, PAGE_LOG_LIMIT);
  assert.deepEqual(slicePageLogSince(model.pageLog, base0), []);
  const noopAtCap = await writtenCase({ guest }, async () => 'noop-at-cap', null, FAST_OPTS);
  assert.equal(noopAtCap.ok, false);
  assert.deepEqual(noopAtCap.pageWrites, []);

  // 2) At the 5000-line cap, newly appended write lines survive front-splicing and are detected (ext: null)
  const freshAtCap = await writtenCase(
    { guest },
    async () => {
      pushBounded('[info] render started');
      pushBounded('[info] the engine finished writing a file it was asked to save (8192 bytes); it is listed under "Files the engine wrote"');
      pushBounded('[info] render finished');
      return 'export-last';
    },
    null,
    FAST_OPTS,
  );
  assert.equal(model.pageLog.length, PAGE_LOG_LIMIT);
  assert.equal(freshAtCap.ok, true);
  assert.equal(freshAtCap.pageWrites.length, 1);
  assert.equal(freshAtCap.pageWrites[0].size, 8192);

  // 3) Crossing the 5000-line cap mid-action (e.g. 4995 -> 5000 with 10 new lines) also preserves only post-action lines
  model.pageLog.length = 0;
  for (let i = 0; i < 4995; i++) model.pageLog.push(`[info] warm line ${i}`);
  const baseCross = await capturePageLogBaseline(guest);
  for (let j = 0; j < 10; j++) {
    pushBounded(j === 5 ? '[info] the engine finished writing a file "cross.wav" (22050 bytes)' : `[info] post line ${j}`);
  }
  assert.equal(model.pageLog.length, PAGE_LOG_LIMIT);
  const sliced = slicePageLogSince(model.pageLog, baseCross);
  assert.equal(sliced.length, 10);
  const pwCross = await pageWrites(guest, baseCross);
  assert.equal(pwCross.length, 1);
  assert.equal(pwCross[0].name, 'cross.wav');
  assert.equal(pwCross[0].size, 22050);

  // 4) If the pre-action tail fingerprint cannot be found at all, slicePageLogSince fails closed (returns [] rather than unscoped pre-action lines)
  const unrelatedLog = ['[info] the engine finished writing a file "stale.flp" (4096 bytes)'];
  assert.deepEqual(slicePageLogSince(unrelatedLog, baseCross), []);
});

test('waitOpened ignores transient popup st.title ("Song info") while mainTitle is unchanged, and exits once mainTitle updates (#2177)', async () => {
  const { guest, model } = makeMockGuest({
    state: 'engine-idle',
    title: 'Song info',
    windows: [{ lid: 1, cls: 'TFruityLoopsMainForm', title: 'FL Studio 2025' }],
  });

  let polls = 0;
  const origState = guest.state.bind(guest);
  guest.state = async () => {
    polls++;
    if (polls === 4) {
      model.windows = [{ lid: 1, cls: 'TFruityLoopsMainForm', title: 'NewStuff.flp - FL Studio 2025' }];
    }
    return origState();
  };

  const res = await waitOpened(guest, {
    box: 'explorer',
    name: 'NewStuff.flp',
    before: { title: 'FL Studio 2025' },
    logStart: 0,
    ms: 500,
    minWaitMs: 0,
    pollMs: 5,
    settleMs: 0,
    missingSettleMs: 0,
  });

  assert.ok(polls >= 4, `expected waitOpened to keep polling past popup st.title until mainTitle updated (polls=${polls})`);
  assert.equal(res.opened, true);
  assert.equal(res.titleChanged, true);
  assert.equal(res.title, 'NewStuff.flp - FL Studio 2025');
  assert.equal(res.mainTitle, 'NewStuff.flp - FL Studio 2025');
  assert.equal(res.pageTitle, 'Song info');
});

test('waitOpened does not exit early on transient windowTable failure or persistent popup when mainTitle stays unchanged (#2177)', async () => {
  const { guest, model } = makeMockGuest({
    state: 'engine-idle',
    title: 'Problems loading the project',
    windows: [{ lid: 1, cls: 'TFruityLoopsMainForm', title: 'FL Studio 2025' }],
  });

  const baseEv = guest.ev.bind(guest);
  let dumpCalls = 0;
  guest.ev = async (expr) => {
    if (expr.includes('deskDumpBase64')) {
      dumpCalls++;
      if (dumpCalls === 1) throw new Error('transient dump failure');
    }
    return baseEv(expr);
  };

  const timedOut = await waitOpened(guest, {
    box: 'explorer',
    name: 'NewStuff.flp',
    before: { title: 'FL Studio 2025' },
    logStart: 0,
    ms: 40,
    minWaitMs: 0,
    pollMs: 5,
    settleMs: 0,
    missingSettleMs: 0,
  });

  assert.ok(dumpCalls >= 2, `expected polling to continue past transient dump failure (dumpCalls=${dumpCalls})`);
  assert.equal(timedOut.opened, false);
  assert.equal(timedOut.titleChanged, false);
  assert.equal(timedOut.title, 'FL Studio 2025');
  assert.equal(timedOut.pageTitle, 'Problems loading the project');

  // Exits cleanly when engineLog records the filename even if mainTitle stays unchanged (e.g., reopening same file)
  model.engineLog.push('[err] open: NewStuff.flp');
  const byLog = await waitOpened(guest, {
    box: 'explorer',
    name: 'NewStuff.flp',
    before: { title: 'FL Studio 2025' },
    logStart: 0,
    ms: 500,
    minWaitMs: 0,
    pollMs: 5,
    settleMs: 0,
    missingSettleMs: 0,
  });
  assert.equal(byLog.opened, true);
  assert.equal(byLog.titleChanged, false);
  assert.equal(byLog.logHit, '[err] open: NewStuff.flp');

  // Re-reads engineLog after post-loop settle so a log hit arriving during settle is not lost
  model.engineLog.length = 0;
  setTimeout(() => {
    model.engineLog.push('[err] open: Settled.flp');
  }, 15);
  const bySettleLog = await waitOpened(guest, {
    box: 'explorer',
    name: 'Settled.flp',
    before: { title: 'FL Studio 2025' },
    logStart: 0,
    ms: 10,
    minWaitMs: 0,
    pollMs: 5,
    settleMs: 35,
    missingSettleMs: 0,
  });
  assert.equal(bySettleLog.opened, true);
  assert.equal(bySettleLog.logHit, '[err] open: Settled.flp');
});
