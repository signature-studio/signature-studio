// R4-4l: runs the P2 profile scenario (tools/verify-kit/tools/scn-r44l-p2prof.json: the P2 operations of scn-lat-ff.json up to the start of playback, then 10 s of playback under the V8 CPU profile of every Worker and the Worker CPU of the same 10 s) once with sdriveg2-lat-tp.mjs against the bundle given as the first argument. Same serving as serve-once-r44.mjs. Usage: node tools/verify-kit/serve-once-r44l.mjs <bundle dir (absolute)>. Output: out/r44l-<N>/ (play-w<k>.cpuprofile, report.json).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { freePort } from '../boot-check/cdp.mjs';

const bundleDir = path.resolve(process.argv[2] ?? '');
if (!fs.existsSync(path.join(bundleDir, 'manifest.json'))) {
  console.error('usage: node serve-once-r44l.mjs <bundle dir (absolute)>');
  process.exit(2);
}
const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, 'manifest.json'), 'utf8'));
const BUNDLE = /^\/assets\/([^/]+)\//.exec(manifest.engine.wasm.url)?.[1];
if (!BUNDLE) { console.error('manifest.json: no /assets/<name>/ prefix in engine.wasm.url'); process.exit(2); }
const kit = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(kit, '..', '..');
const appDir = path.join(repo, 'app');
const zip = path.join(os.homedir(), 'ダウンロード', 'serina1-serum2.zip');
const scenarios = path.join(kit, 'tools', 'scn-r44l-p2prof.json');
// each run gets its own folder: r44-<largest existing number + 1>
const nextOut = () => {
  const dir = path.join(kit, 'out');
  const re = /^r44l-(\d+)$/;
  const ns = fs.existsSync(dir) ? fs.readdirSync(dir).map((d) => re.exec(d)).filter(Boolean).map((m) => Number(m[1])) : [];
  return path.join(dir, `r44l-${ns.length ? Math.max(...ns) + 1 : 1}`);
};
const outDir = nextOut();
const tail = (s, n) => s.split('\n').slice(-n).join('\n');

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-once-r44-'));
  const assets = path.join(root, 'assets');
  let server = null;
  try {
    fs.mkdirSync(path.join(assets, 'proj'), { recursive: true });
    fs.symlinkSync(bundleDir, path.join(assets, BUNDLE));
    fs.copyFileSync(path.join(bundleDir, 'manifest.json'), path.join(assets, 'manifest.json'));
    fs.symlinkSync(zip, path.join(assets, 'proj', 'serina1-serum2.zip'));
    process.env.SS_ASSETS_DIR = assets;
    const vite = await import(pathToFileURL(createRequire(path.join(appDir, 'package.json')).resolve('vite')).href);
    const port = await freePort();
    server = await vite.preview({ root: appDir, logLevel: 'silent', preview: { host: '127.0.0.1', port, strictPort: true } });
    const child = spawn(process.execPath, [path.join(kit, 'tools', 'sdriveg2-lat-tp.mjs'), '--browser', 'chrome', '--url', `http://127.0.0.1:${port}/`, '--out', outDir, '--app', appDir, '--scenarios', scenarios, '--viewport', '2260x1116'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const rc = await new Promise((resolve) => child.on('close', resolve));
    process.stdout.write(`rc=${rc}\nout=${outDir}\n--- stdout (tail)\n${tail(out, 30)}\n--- stderr (tail)\n${tail(err, 30)}\n`);
    process.exitCode = rc ?? 1;
  } finally {
    if (server) await server.close().catch(() => {});
    try { fs.unlinkSync(path.join(assets, BUNDLE)); fs.unlinkSync(path.join(assets, 'proj', 'serina1-serum2.zip')); } catch { /* not made */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

await main();
