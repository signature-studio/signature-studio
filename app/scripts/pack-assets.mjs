#!/usr/bin/env node
// Builds an engine BUNDLE directory: manifest.json, the engine wasm, the emscripten glue, the seed pack (the guest's virtual files, SSSEEDP1) and the DLL pack,
// with SHA-256s, and the brotli-compressed form of each of the four files. It never uploads anything and never needs credentials.
//
//   node scripts/pack-assets.mjs --out DIR --name NAME --version VER --engine-wasm FILE --glue FILE --seed-pack FILE --dll-dir DIR --host-files emscripten-X.Y.Z --args "/data/FLEngine_x64.dll /data/mod1.dll:/data/mod2.dll"
//        [--env K=V]... [--root /data] [--engine-hints first=49,stop=55,variant=Oz] [--stop-note "TEXT CONTAINED IN THE ENGINE'S STOP MESSAGE=>NOTE"]... [--lazy-dll FILE]... [--lazy-file SRC=PATH]... [--brotli-quality 5] [--lazy-quality 6] [--cache-dir DIR|off] [--jobs N] [--prefix KEY_PREFIX] [--description TEXT]
//   scripts/build-engine-bundle.sh calls it (decision 0137). --glue is the emscripten ES module sigengine.js (-sMODULARIZE=1 -sEXPORT_ES6=1) linked with -sFILESYSTEM=0 by the Emscripten named in --host-files (decision 0221: the page
//   answers the engine's file reads from the pack bytes). --seed-pack is an SSSEEDP1 pack (app/scripts/pack-seed.mjs), --dll-dir the engine and module DLLs (packed as sspack1: pack path = file name).
//   --stop-note texts are shown by the UI when the engine's stop message contains the text before `=>` (repeatable). The engine wasm must export the desktop compositor (ss_desk_compose, ss_desk_resync): the page shows
//   the engine through it and has no other way (decision 0223).
//   --lazy-dll FILE (repeatable, Issue #1314): a file of --dll-dir that the page downloads AFTER the engine has started. It is not in the DLL pack; the manifest names it under `lazy` with its path under the
//   engine's root (the file name). Nothing names a lazy file by default: the start-up downloads are the same as before.
//   --lazy-file SRC=PATH (repeatable, Issue #1315): any other file that the page downloads after the engine has started, SRC on the disk and PATH under the engine's root (for example
//   seed/<host path> for a file that pack-seed.mjs --lazy leaves out of the seed pack). Named as --lazy-dll is; `name` is the file name of PATH. The DLL lazy files come first in the manifest's order.
//   --lazy-tree DIR (required; decision 0314, L-127): the lazy install tree that pack-lazy-tree.mjs packed in DIR. Its index goes to raw/<KEY_PREFIX>/vfs-index.bin (identity),
//   its chunk objects to br/<KEY_PREFIX>/<sha256>.chk (brotli streams, Content-Encoding br) and raw/<KEY_PREFIX>/<sha256>.chk (identity streams). The objects sit in the same
//   directories as the other bundle files (br/<KEY_PREFIX>/ and raw/<KEY_PREFIX>/): the boot gate stages a bundle's subdirectories recursively (tools/boot-check/stage-assets.mjs). The manifest names them under `vfsTree`.
//
// The layout is the bucket's: br/<KEY_PREFIX>/<file> is each of the four files brotli-compressed, to be uploaded under the key <KEY_PREFIX>/<file> with Content-Encoding br;
// raw/<KEY_PREFIX>/manifest.json is the manifest (no encoding). SHA256SUMS lists every file of the directory. Nothing else is written.
// The same input gives the same manifest.json and SHA256SUMS bytes (the manifest carries no clock), with or without cache entries.
// The keys are <KEY_PREFIX>/<base>.<12 hex of sha256>.<ext>, so `aws s3 sync out/br s3://BUCKET/` and `aws s3 cp out/raw/PREFIX/manifest.json s3://BUCKET/PREFIX/` put the bundle in place.
// SS_ASSETS_DIR=<DIR>/.. (the parent of PREFIX, see README) serves them at /assets/ for `npm run dev` and `npm run preview`.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, threadId, Worker } from 'node:worker_threads';
import zlib from 'node:zlib';
import { INCOMPRESSIBLE_EXTS } from './pack-lazy-tree.mjs';

const sha256File = (f) =>
  new Promise((res, rej) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(f)
      .on('data', (d) => h.update(d))
      .on('end', () => res(h.digest('hex')))
      .on('error', rej);
  });

// A cache entry is the brotli form of the source file, and its key is the source's SHA-256: it is a hit only when it decodes to that digest.
async function cacheEntryMatches(cacheFile, sha) {
  const h = crypto.createHash('sha256');
  try {
    await pipeline(fs.createReadStream(cacheFile), zlib.createBrotliDecompress(), async (decoded) => {
      for await (const chunk of decoded) h.update(chunk);
    });
  } catch {
    return false;
  }
  return h.digest('hex') === sha;
}

async function compressFile(src, dst, quality, size) {
  const t = zlib.createBrotliCompress({
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: quality,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: size,
      [zlib.constants.BROTLI_PARAM_LGWIN]: 24,
    },
  });
  await pipeline(fs.createReadStream(src), t, fs.createWriteStream(dst));
  return fs.statSync(dst).size;
}

async function runEmitTask(task) {
  const { idx, srcFile, base, ext, outDir, prefix, urlBase, quality, cacheDir } = task;
  const sha = await sha256File(srcFile);
  const size = fs.statSync(srcFile).size;
  const fname = `${base}.${sha.slice(0, 12)}.${ext}`;
  const brFile = path.join(outDir, 'br', prefix, fname);
  fs.mkdirSync(path.dirname(brFile), { recursive: true });

  const cacheName = cacheDir ? `${sha}-q${quality}.br` : null;
  const cacheFile = cacheName ? path.join(cacheDir, cacheName) : null;
  const part = `${brFile}.${process.pid}.${threadId}.part`;
  let encSize;
  let cached = false;
  if (cacheFile && fs.existsSync(cacheFile)) {
    if (await cacheEntryMatches(cacheFile, sha)) {
      fs.copyFileSync(cacheFile, part);
      fs.renameSync(part, brFile);
      encSize = fs.statSync(brFile).size;
      cached = true;
    } else {
      try {
        fs.rmSync(cacheFile, { force: true });
      } catch {
        /* ignore: the entry is rewritten below */
      }
    }
  }
  if (!cached) {
    encSize = await compressFile(srcFile, part, quality, size);
    fs.renameSync(part, brFile);
    if (cacheFile) {
      fs.mkdirSync(cacheDir, { recursive: true });
      const cachePart = `${cacheFile}.${process.pid}.${threadId}.part`;
      try {
        fs.copyFileSync(brFile, cachePart);
        fs.renameSync(cachePart, cacheFile);
      } catch {
        try {
          fs.rmSync(cachePart, { force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }
  const brSha = await sha256File(brFile);
  const relBrPath = path.relative(outDir, brFile).split(path.sep).join('/');
  // Issue #1373: a # in a name would end the URL's path at the fragment, so the URL writes # % ? as escapes (the file keeps its name)
  const ref = {
    url: urlBase + fname.replace(/[%#?]/g, (c) => encodeURIComponent(c)),
    size,
    sha256: sha,
    compression: 'br',
    encodedSize: encSize,
  };
  return { idx, ref, relBrPath, brSha, cached, cacheName };
}

if (!isMainThread) {
  parentPort.on('message', async (task) => {
    if (task === null) {
      parentPort.close();
      return;
    }
    try {
      parentPort.postMessage({ ok: true, result: await runEmitTask(task) });
    } catch (e) {
      parentPort.postMessage({ ok: false, error: String(e?.stack ?? e) });
    }
  });
} else {
  function parseArgs(argv) {
    const a = { env: {}, flags: new Set() };
    for (let i = 0; i < argv.length; i++) {
      const t = argv[i];
      if (!t.startsWith('--')) throw new Error(`unexpected argument ${t}`);
      const k = t.slice(2);
      if (k === 'help') {
        a.flags.add(k);
        continue;
      }
      const v = argv[++i];
      if (v === undefined) throw new Error(`--${k} needs a value`);
      if (k === 'env') {
        const j = v.indexOf('=');
        if (j < 1) throw new Error('--env K=V');
        a.env[v.slice(0, j)] = v.slice(j + 1);
      } else if (k === 'stop-note' || k === 'lazy-dll' || k === 'lazy-file') (a[k] ??= []).push(v);
      else a[k] = v;
    }
    return a;
  }

  function walk(dir, base = dir, out = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1))) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, base, out);
      else if (e.isFile())
        out.push({
          path: path.relative(base, full).split(path.sep).join('/'),
          data: new Uint8Array(fs.readFileSync(full)),
        });
    }
    return out;
  }

  function parseKv(text) {
    const o = {};
    for (const part of String(text ?? '')
      .split(',')
      .filter(Boolean)) {
      const j = part.indexOf('=');
      if (j < 1) throw new Error(`bad key=value list: ${text}`);
      o[part.slice(0, j)] = part.slice(j + 1);
    }
    return o;
  }

  function effectiveQuality(ext, quality, isLazy, lazyQualityOpt) {
    if (INCOMPRESSIBLE_EXTS.has(ext.toLowerCase())) return Math.min(quality, 1);
    if (isLazy) return lazyQualityOpt !== undefined ? lazyQualityOpt : Math.min(quality, 6);
    return quality;
  }

  function pruneCacheDir(cacheDir, activeFiles) {
    if (!cacheDir || activeFiles.size === 0 || !fs.existsSync(cacheDir)) return 0;
    let removed = 0;
    for (const entry of fs.readdirSync(cacheDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const isCacheFile = entry.name.endsWith('.br') || /\.br\.\d+\.\d+\.part$/.test(entry.name);
      if (!isCacheFile || activeFiles.has(entry.name)) continue;
      try {
        fs.rmSync(path.join(cacheDir, entry.name), { force: true });
        removed++;
      } catch {
        /* ignore */
      }
    }
    return removed;
  }

  async function runPool(tasks, maxWorkers) {
    if (tasks.length === 0) return [];
    const results = new Array(tasks.length);
    if (maxWorkers <= 1 || tasks.length === 1) {
      for (const task of tasks) results[task.idx] = await runEmitTask(task);
      return results;
    }
    // Longest-processing-time first: schedule the largest files first so big assets compress in parallel.
    const queue = [...tasks].sort((a, b) => b.approxSize - a.approxSize);
    const nWorkers = Math.min(maxWorkers, queue.length);
    const selfPath = fileURLToPath(import.meta.url);
    let cursor = 0;
    let failed = null;

    await new Promise((resolve, reject) => {
      let active = nWorkers;
      const workers = [];
      const stopAll = () => {
        for (const w of workers) {
          try {
            w.terminate();
          } catch {
            /* ignore */
          }
        }
      };
      const feed = (w) => {
        if (failed) return;
        if (cursor < queue.length) {
          w.postMessage(queue[cursor++]);
        } else {
          w.postMessage(null);
        }
      };
      for (let i = 0; i < nWorkers; i++) {
        const w = new Worker(selfPath);
        workers.push(w);
        w.on('message', (msg) => {
          if (failed) return;
          if (!msg.ok) {
            failed = new Error(msg.error);
            stopAll();
            reject(failed);
            return;
          }
          results[msg.result.idx] = msg.result;
          feed(w);
        });
        w.on('error', (err) => {
          if (failed) return;
          failed = err;
          stopAll();
          reject(err);
        });
        w.on('exit', (code) => {
          if (failed) return;
          if (code !== 0) {
            failed = new Error(`pack-assets worker exited with code ${code}`);
            stopAll();
            reject(failed);
            return;
          }
          if (--active === 0) resolve();
        });
        feed(w);
      }
    });
    return results;
  }

  async function main() {
    const [{ buildPack }, { validateManifest, formatErrors }, { wasmHasDesk }] = await Promise.all([
      import('../src/bundle/pack.ts'),
      import('../src/bundle/manifest.ts'),
      import('./lib/wasm-exports.mjs'),
    ]);

    const args = parseArgs(process.argv.slice(2));
    if (args.flags.has('help') || !args.out) {
      console.log(
        fs
          .readFileSync(fileURLToPath(import.meta.url), 'utf8')
          .split('\n')
          .slice(1)
          .filter((l, i, all) => all.slice(0, i + 1).every((x) => x.startsWith('//')))
          .map((l) => l.slice(3))
          .join('\n'),
      );
      process.exit(args.flags.has('help') ? 0 : 2);
    }
    const out = path.resolve(args.out);
    fs.mkdirSync(out, { recursive: true });
    const prefix = (args.prefix ?? '').replace(/^\/+|\/+$/g, '');
    const urlBase = '/assets/' + (prefix ? prefix + '/' : '');
    const quality = Number(args['brotli-quality'] ?? 5);
    const lazyQualityOpt = args['lazy-quality'] !== undefined ? Number(args['lazy-quality']) : undefined;
    const cacheArg = args['cache-dir'];
    const cacheDir =
      cacheArg === 'off' || cacheArg === 'none'
        ? null
        : path.resolve(cacheArg ?? path.join(path.dirname(out), '.br-cache'));
    const jobs = Math.max(1, Number(args.jobs ?? os.availableParallelism()));

    for (const k of ['name', 'version', 'engine-wasm', 'seed-pack', 'dll-dir', 'host-files', 'args', 'lazy-tree'])
      if (!args[k]) throw new Error(`--${k} is required`);
    const { name, version, description } = args;
    const wasmSrc = path.resolve(args['engine-wasm']);
    const seedFile = path.resolve(args['seed-pack']);
    const dllDir = path.resolve(args['dll-dir']);

    // decision 0223 (desk2): the page shows the engine through the runtime's desktop compositor and has no other way, so a wasm without it is not a bundle
    if (!wasmHasDesk(wasmSrc))
      throw new Error(
        'this engine wasm does not export the desktop compositor (ss_desk_compose, ss_desk_resync): build the runtime with ss_desk.c',
      );
    // a seed pack in the SSSEEDP1 format (app/scripts/pack-seed.mjs, decision 0134): named in the manifest as it is
    const magic = fs.readFileSync(seedFile).subarray(0, 8).toString('latin1');
    if (magic !== 'SSSEEDP1') throw new Error(`${seedFile} is not an SSSEEDP1 pack (magic ${JSON.stringify(magic)})`);

    const hints = parseKv(args['engine-hints']);
    const stopNotes = [];
    for (const t of args['stop-note'] ?? []) {
      const j = t.indexOf('=>');
      if (j < 1) throw new Error('--stop-note "CONTAINS=>NOTE"');
      stopNotes.push({ contains: t.slice(0, j), note: t.slice(j + 2) });
    }

    const dllAll = walk(dllDir);
    // Issue #1314: the --lazy-dll files are not in the DLL pack (they are downloaded after the engine has started)
    const lazyNames = args['lazy-dll'] ?? [];
    for (const n of lazyNames)
      if (!dllAll.some((f) => f.path === n)) throw new Error(`--lazy-dll ${n}: no such file in --dll-dir ${dllDir}`);
    const dllFiles = dllAll.filter((f) => !lazyNames.includes(f.path));

    const lazyFileSpecs = [];
    for (const t of args['lazy-file'] ?? []) {
      const j = t.indexOf('=');
      if (j < 1 || j === t.length - 1) throw new Error('--lazy-file SRC=PATH');
      const src = path.resolve(t.slice(0, j)),
        p = t.slice(j + 1);
      if (!fs.existsSync(src)) throw new Error(`--lazy-file ${t.slice(0, j)}: no such file`);
      lazyFileSpecs.push({ src, p });
    }

    const tmp = path.join(out, '.tmp');
    fs.mkdirSync(tmp, { recursive: true });
    const dllPackPath = path.join(tmp, 'dll.sspack');
    fs.writeFileSync(dllPackPath, buildPack(dllFiles));

    const tasks = [];
    const queueEmit = (srcFile, base, ext, isLazy) => {
      const idx = tasks.length;
      const approxSize = fs.statSync(srcFile).size;
      const effQ = effectiveQuality(ext, quality, isLazy, lazyQualityOpt);
      tasks.push({ idx, srcFile, base, ext, outDir: out, prefix, urlBase, quality: effQ, cacheDir, approxSize });
      return idx;
    };

    const wasmIdx = queueEmit(wasmSrc, 'engine', 'wasm', false);
    const seedIdx = queueEmit(seedFile, 'seed', 'sspack', false);
    const dllIdx = queueEmit(dllPackPath, 'dll', 'sspack', false);
    const lazyMeta = [];
    for (const n of lazyNames) {
      const ext = path.extname(n);
      lazyMeta.push({
        name: n,
        path: n,
        idx: queueEmit(path.join(dllDir, n), path.basename(n, ext), ext.slice(1) || 'bin', true),
      });
    }
    for (const { src, p } of lazyFileSpecs) {
      const ext = path.extname(p);
      lazyMeta.push({
        name: path.basename(p),
        path: p,
        idx: queueEmit(src, path.basename(p, ext), ext.slice(1) || 'bin', true),
      });
    }

    let emitted;
    try {
      emitted = await runPool(tasks, jobs);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    let vfsSummary = null;
    const wasm = emitted[wasmIdx].ref;
    const options = {
      root: args.root ?? '/data',
      hostFilesAbi: args['host-files'],
      ...(hints.first !== undefined
        ? {
            hints: {
              firstPixelSeconds: Number(hints.first),
              ...(hints.stop !== undefined ? { stopSeconds: Number(hints.stop) } : {}),
              ...(hints.variant ? { variant: hints.variant } : {}),
            },
          }
        : {}),
      ...(stopNotes.length ? { stopNotes } : {}),
    };
    const seedPack = { ...emitted[seedIdx].ref, format: 'ssseedp1' };
    const dllPack = { ...emitted[dllIdx].ref, format: 'sspack1' };
    const lazy = lazyMeta.map((m) => ({ name: m.name, path: m.path, ...emitted[m.idx].ref }));

    // decision 0314 (L-127): the lazy install tree that pack-lazy-tree.mjs packed before the seed pack (the seed list names its index). The objects are copied as they are:
    // the brotli ones to br/ (Content-Encoding br), the identity ones to raw/, and the index to raw/ (identity).
    const treeDir = path.resolve(args['lazy-tree']);
    const tree = JSON.parse(fs.readFileSync(path.join(treeDir, 'tree.json'), 'utf8'));
    const indexBytes = fs.readFileSync(path.join(treeDir, 'index.bin'));
    const indexSha = crypto.createHash('sha256').update(indexBytes).digest('hex');
    if (indexSha !== tree.index.sha256 || indexBytes.length !== tree.index.size)
      throw new Error(`${treeDir}: index.bin is not the index that tree.json names`);
    const vfsRawDir = path.join(out, 'raw', prefix);
    const vfsBrDir = path.join(out, 'br', prefix);
    let copied = 0;
    for (const dir of [vfsBrDir, vfsRawDir]) {
      if (!fs.existsSync(dir)) continue;
      for (const old of fs.readdirSync(dir)) if (/^[0-9a-f]{64}\.chk$/.test(old)) fs.rmSync(path.join(dir, old));
    }
    for (const [from, to] of [
      [path.join(treeDir, 'br'), vfsBrDir],
      [path.join(treeDir, 'raw'), vfsRawDir],
    ]) {
      if (!fs.existsSync(from)) continue;
      fs.mkdirSync(to, { recursive: true });
      for (const f of fs.readdirSync(from)) {
        if (!/^[0-9a-f]{64}\.chk$/.test(f)) throw new Error(`${path.join(from, f)}: not a chunk object`);
        fs.copyFileSync(path.join(from, f), path.join(to, f));
        copied++;
      }
    }
    if (copied !== tree.chunks) throw new Error(`${treeDir}: ${copied} chunk objects, tree.json names ${tree.chunks}`);
    fs.mkdirSync(vfsRawDir, { recursive: true });
    fs.writeFileSync(path.join(vfsRawDir, 'vfs-index.bin'), indexBytes);
    const vfsTree = {
      index: { url: urlBase + 'vfs-index.bin', size: indexBytes.length, sha256: indexSha, compression: 'identity' },
      chunkPrefix: urlBase,
      chunks: copied,
    };
    vfsSummary = `  vfs tree     ${tree.files} files, ${tree.dirs} dirs, ${tree.logicalBytes} B, ${copied} chunk objects, index ${indexBytes.length} B (${treeDir})`;

    const manifest = {
      schema: 1,
      bundle: { name, version, ...(description ? { description } : {}) },
      engine: {
        kind: 'signature-studio-v1',
        wasm,
        args: args.args.split(/\s+/).filter(Boolean),
        env: args.env,
        options,
      },
      seedPack,
      dllPack,
      lazy,
      vfsTree,
    };
    const v = validateManifest(manifest);
    if (!v.ok) throw new Error('the manifest this script built is invalid:\n' + formatErrors(v.errors));
    const rawDir = path.join(out, 'raw', prefix);
    fs.mkdirSync(rawDir, { recursive: true });
    fs.writeFileSync(path.join(rawDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

    // checksums of every file of the directory (SHA256SUMS itself excluded), reusing worker-computed digests
    const knownShas = new Map();
    for (const r of emitted) knownShas.set(r.relBrPath, r.brSha);
    const relFiles = fs
      .readdirSync(out, { recursive: true })
      .map((f) => String(f).split(path.sep).join('/'))
      .sort();
    const sums = [];
    for (const rel of relFiles) {
      const full = path.join(out, rel);
      if (rel === 'SHA256SUMS' || !fs.statSync(full).isFile()) continue;
      const digest = knownShas.get(rel) ?? (await sha256File(full));
      sums.push(`${digest}  ${rel}`);
    }
    fs.writeFileSync(path.join(out, 'SHA256SUMS'), sums.join('\n') + '\n');

    const activeCacheFiles = new Set();
    for (const r of emitted) {
      if (r.cacheName) activeCacheFiles.add(r.cacheName);
    }
    const pruned = pruneCacheDir(cacheDir, activeCacheFiles);

    const hits = emitted.filter((r) => r.cached).length;
    console.log(
      `bundle ${name} ${version} -> ${out} (${emitted.length} files, ${hits} cache hits, ${Math.min(jobs, emitted.length)} workers${pruned > 0 ? `, ${pruned} stale pruned` : ''})`,
    );
    console.log(
      `  engine wasm  ${wasm.size} B  sha256 ${wasm.sha256}  stored as ${wasm.compression}${wasm.encodedSize ? ` (${wasm.encodedSize} B)` : ''}`,
    );
    console.log(`  seed pack    ${seedPack.size} B  sha256 ${seedPack.sha256}  ${seedPack.format}`);
    console.log(`  dll pack     ${dllPack.size} B  sha256 ${dllPack.sha256}  ${dllFiles.length} files`);
    for (const l of lazy)
      console.log(`  lazy         ${l.size} B  sha256 ${l.sha256}  ${l.name} (after the engine starts)`);
    if (vfsSummary) console.log(vfsSummary);
    console.log(
      `  upload       ${path.join(out, 'br')} (Content-Encoding br) and ${path.join(out, 'raw')} (manifest.json); nothing was uploaded`,
    );
  }

  main().catch((e) => {
    console.error(String(e.message ?? e));
    process.exit(1);
  });
}
