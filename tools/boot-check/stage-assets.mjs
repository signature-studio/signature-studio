// Stages the assets that the app serves at /assets/ (app/tools/assets-middleware.ts) for one bundle, from the two directories that app/scripts/pack-assets.mjs writes:
// raw/<name>/ holds manifest.json and any uncompressed assets, and br/<name>/ holds each brotli-compressed asset under its name without .br (the bucket's key; the Worker serves it with Content-Encoding br).
// Both trees are walked recursively so nested subdirectories are preserved: each raw file is linked as <rel> and each br file as <rel>.br, the name the middleware looks for, so the bytes are the ones the Worker serves from R2. The links point at the bundle; only top-level manifest.json is copied.
import fs from 'node:fs';
import path from 'node:path';

function linkTree(srcRoot, dstRoot, suffix) {
  for (const entry of fs.readdirSync(srcRoot, { withFileTypes: true })) {
    const src = path.join(srcRoot, entry.name);
    const dst = path.join(dstRoot, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(dst, { recursive: true });
      linkTree(src, dst, suffix);
    } else if (entry.isFile()) {
      fs.symlinkSync(src, `${dst}${suffix}`);
    }
  }
}

export function stageAssets({ rawDir, brDir, assets, bundle }) {
  if (!fs.existsSync(brDir)) throw new Error(`no ${brDir}: the brotli directory of the bundle must be next to raw/`);
  const absRawDir = path.resolve(rawDir);
  const absBrDir = path.resolve(brDir);
  const dir = path.join(assets, bundle);
  fs.mkdirSync(dir, { recursive: true });
  linkTree(absRawDir, dir, '');
  linkTree(absBrDir, dir, '.br');
  fs.copyFileSync(path.join(absRawDir, 'manifest.json'), path.join(assets, 'manifest.json'));
  return dir;
}
