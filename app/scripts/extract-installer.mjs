#!/usr/bin/env node
// Extracts, from the FL Studio NSIS installer, the product files that the engine bundle build reads, into HOST_ROOT, and checks every file's SHA-256.
// The port of ci/lib/extract_fl.py (the same rows, the same checks, the same manifest); the NSIS reading is in lib/nsis.mjs and lib/nsis-script.mjs.
//
//   node app/scripts/extract-installer.mjs INSTALLER HOST_ROOT --dlls ci/extract-dlls.tsv --seed lift/harness/seeds/vfs-seed-idle1.tsv [--plugins lift/plugins] [--external DIR] [--manifest OUT.sha256]
//
//   * --dlls: the engine DLL and the bundled DLLs, found by name in the installer's EXTRACTFILE list, each with the SHA-256 it must have.
//   * --seed: every row of the VFS seed list that has a host file (guest path TAB host path TAB SHA-256): the guest path is looked up in the install tree of the NSIS
//             script (decision 0129), the stream is extracted to HOST_ROOT/<host path>.
//             Exception (decision 0236): a row whose host path is under lift/harness/seeds/os-fonts/ (or lift/harness/seeds/vital/, Issue #3123) names a file of THIS repository: it is copied to HOST_ROOT/<host path>
//             and checked against the row's SHA-256 like the others.
//   * --plugins: the folder of the plugins (Issue #1369). Each lift/plugins/<name>/plugin.tsv adds its DLL rows to --dlls and its seed rows to --seed (lib/plugin-rows.mjs).
//             Without the folder, nothing is added.
//   * --external: the folder of the external modules (Issue #1838; default lift/out-app/external-vst3). A row of an external module (its guest path is
//             VST3\<file>.vst3) is not in the FL installer: its file is taken from this folder, the file of its name (at any depth) whose size and
//             SHA-256 are the row's. ss-build's extract stage writes this folder before this script runs (tools/external-inputs/extract.mjs DIR OUT,
//             OUT/<plugin>/<file>), so a row without its file is exit 2.
// The installer is only read. A row whose SHA-256 differs stops the run with exit 2; the files written before it stay in HOST_ROOT.
// --manifest writes `SHA-256  relative path` for every written file (sorted): its SHA-256 is the identity of the extraction.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Installer, extractFiles, parseBlocks, readHeader, streamFile } from './lib/nsis.mjs';
import { Script, assertSameBytesAcrossSections, installTree } from './lib/nsis-script.mjs';
import { pluginRows } from './lib/plugin-rows.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLUGINS = 'lift/plugins';
const REPO_ROWS = ['lift/harness/seeds/os-fonts/', 'lift/harness/seeds/vital/']; // Issue #3123: the Vital Work Offline settings (vital/Vital.config)
const isRepoRow = (rel) => REPO_ROWS.some((prefix) => rel.startsWith(prefix));
const LAZY_FILE = '@lazy-file:'; // Issue #1345: the host field of a row the page serves after the start (the file is still extracted)
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const EXTERNAL = 'lift/out-app/external-vst3';

// The files named `name` (lower case) under dir, at any depth.
function filesNamed(dir, name) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((ent) => {
    const file = path.join(dir, ent.name);
    if (ent.isDirectory()) return filesNamed(file, name);
    return ent.name.toLowerCase() === name ? [file] : [];
  });
}

// The names the file of an external module e can have (Issue #2891): a .vst3 row's file is the installer's 64-bit `<name>_64` (kHs Filter.vst3_64), as
// extract.mjs names it; plugins.rs extracted_names has the same names.
const extractedNames = (name) => (name.endsWith('.vst3') ? [name, `${name}_64`] : [name]);

// The file of an external module e (lib/plugin-rows.mjs): the one of its name whose size and SHA-256 are the row's, or null when none is.
function externalModule(dir, e) {
  for (const name of extractedNames(e.name)) {
    for (const file of filesNamed(dir, name)) {
      const data = fs.readFileSync(file);
      if (data.length === e.size && sha256(data) === e.sha256) return data;
    }
  }
  return null;
}

function rows(file) {
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r\n|\r|\n/)
    .filter((ln) => ln.trim() !== '' && !ln.startsWith('#'))
    .map((ln) => ln.split('\t'));
}

function place(dest, data) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(`${dest}.part`, data);
  fs.renameSync(`${dest}.part`, dest);
}

function main(argv) {
  if (argv.length < 3 || !argv.includes('--dlls') || !argv.includes('--seed')) {
    console.log(
      'usage: extract-installer.mjs INSTALLER HOST_ROOT --dlls TSV --seed TSV [--plugins DIR] [--external DIR] [--manifest OUT]',
    );
    return 64;
  }
  const [instFile, rootArg] = argv;
  const opt = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : undefined);
  const dlls = opt('--dlls'),
    seed = opt('--seed'),
    manifest = opt('--manifest'),
    externalDir = opt('--external') ?? EXTERNAL;
  const root = path.resolve(rootArg);
  let extra;
  try {
    extra = pluginRows(opt('--plugins') ?? PLUGINS);
  } catch (e) {
    console.error(`extract_fl: ${e.message}`);
    return 2;
  }
  const written = new Map();
  const inst = new Installer(instFile);
  try {
    const { hdr, info } = readHeader(inst);
    const entries = extractFiles(hdr, parseBlocks(hdr).blocks);
    const ds = info.dataStart;
    const seedRows = [...rows(seed), ...extra.seed]
      .filter((r) => r.length >= 3 && r[1] !== '-')
      .map(([guest, host, want]) => [guest, host.startsWith(LAZY_FILE) ? host.slice(LAZY_FILE.length) : host, want]);
    const installerGuests = new Set(
      seedRows.filter(([, rel]) => !isRepoRow(rel)).map(([guest]) => guest.toLowerCase()),
    );
    const unresolved = [];
    const seedFiles = installTree(new Script(inst), undefined, unresolved)
      .filter(([, guest]) => installerGuests.has(guest.toLowerCase()))
      .map(([, guest, off, section]) => [guest, off, section]);
    try {
      assertSameBytesAcrossSections(seedFiles, (off) => streamFile(inst, ds, off));
    } catch (e) {
      console.error(`extract_fl: ${e.message}`);
      return 2;
    }
    const tree = new Map(seedFiles.map(([guest, off]) => [guest.toLowerCase(), off]));
    for (const [name, rel, want] of [...rows(dlls), ...extra.extract]) {
      const cands = [
        ...new Set(entries.filter(([, n]) => n.toLowerCase().endsWith(name.toLowerCase())).map(([, , off]) => off)),
      ].sort((a, b) => a - b);
      let ok = false;
      for (const off of cands) {
        const data = streamFile(inst, ds, off);
        if (sha256(data) === want) {
          place(path.join(root, rel), data);
          ok = true;
          break;
        }
      }
      if (!ok) {
        console.error(`extract_fl: ${name}: ${cands.length} candidate stream(s), none has SHA-256 ${want}`);
        return 2;
      }
      written.set(rel, want);
    }
    for (const e of extra.external) {
      const data = externalModule(externalDir, e);
      if (!data) {
        console.error(
          `extract_fl: external module ${e.name}: no file of ${externalDir} has ${e.size} bytes and SHA-256 ${e.sha256}`,
        );
        return 2;
      }
      place(path.join(root, e.host), data);
      written.set(e.host, e.sha256);
    }
    let n = 0;
    for (const [guest, rel, want] of seedRows) {
      let data;
      if (isRepoRow(rel)) {
        data = fs.readFileSync(path.join(ROOT, rel));
      } else {
        const off = tree.get(guest.toLowerCase());
        if (off === undefined) {
          const why =
            unresolved.length > 0 ? `（未解決の登録変数の宛先 ${unresolved.length} 件があり、その中かもしれない）` : '';
          console.error(`extract_fl: seed row ${guest} is not in the install tree of the NSIS script${why}`);
          return 2;
        }
        data = streamFile(inst, ds, off);
      }
      const got = sha256(data);
      if (got !== want) {
        console.error(`extract_fl: ${guest} has SHA-256 ${got}, the seed list says ${want}`);
        return 2;
      }
      place(path.join(root, rel), data);
      written.set(rel, want);
      n++;
    }
    if (manifest) {
      const lines = [...written.keys()].sort().map((rel) => `${written.get(rel)}  ${rel}\n`);
      fs.writeFileSync(manifest, lines.join(''));
    }
    console.log(
      `extract_fl: ${written.size - n} DLL(s) + ${n} seed file(s) written under ${root}, all SHA-256 verified`,
    );
    return 0;
  } finally {
    inst.close();
  }
}

process.exitCode = main(process.argv.slice(2));
