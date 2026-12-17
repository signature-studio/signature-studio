// The items of an installer through 7-Zip (7z): an NSIS installer (its script and its Deflate or LZMA streams), or an InstallAware installer, a PE with a 7z
// archive inside (Massive XL 2.0.1: 7z -slt gives Type = PE for the installer and Type = 7z for the archive, whose items are listed by their paths). The installer is read, never run.
import { execFileSync } from 'node:child_process';

const MAX_BUFFER = 1 << 30;

/**
 * whether 7-Zip reads the file `file` as an NSIS installer, and the paths of its items (7z l -slt). A file 7-Zip cannot open throws (its stderr is not printed)
 */
export function sevenZipList(file) {
  const out = execFileSync('7z', ['l', '-slt', '-bd', '--', file], { encoding: 'utf8', maxBuffer: MAX_BUFFER, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = out.split(/\r?\n/);
  const sep = lines.indexOf('----------');
  const head = sep >= 0 ? lines.slice(0, sep) : lines;
  const body = sep >= 0 ? lines.slice(sep + 1) : [];
  const entries = [];
  let cur = null;
  for (const ln of body) {
    if (ln.startsWith('Path = ')) {
      cur = { path: ln.slice('Path = '.length), folder: false };
      entries.push(cur);
    } else if (cur && ln === 'Folder = +') {
      cur.folder = true;
    }
  }
  return {
    nsis: lines.includes('Type = Nsis'),
    zip: head.includes('Type = zip'),
    paths: lines.filter((ln) => ln.startsWith('Path = ')).map((ln) => ln.slice('Path = '.length)),
    files: entries.filter((e) => !e.folder).map((e) => e.path),
  };
}

/** the bytes of the item `item` of the archive `file` (7z x -so: written to standard output) */
export function sevenZipRead(file, item) {
  return execFileSync('7z', ['x', '-so', '-bd', '--', file, item], { maxBuffer: MAX_BUFFER, stdio: ['ignore', 'pipe', 'pipe'] });
}
