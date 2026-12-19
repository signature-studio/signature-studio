// The script of an NSIS installer (its instructions, sections and strings) and the files it puts under $INSTDIR: the same reading as
// tools/nsis_script_dump.py (Script, string, entries_of_section) and lift/harness/seeds/gen_install_tree.py (walk), for the entries of FL Studio's installer.
import { entrySize, parseBlocks, readHeader } from './nsis.mjs';

const BUILTIN = [...Array(10).keys()]
  .map((i) => `$${i}`)
  .concat(
    [...Array(10).keys()].map((i) => `$R${i}`),
    [
      '$CMDLINE',
      '$INSTDIR',
      '$OUTDIR',
      '$EXEDIR',
      '$LANGUAGE',
      '$TEMP',
      '$PLUGINSDIR',
      '$EXEPATH',
      '$EXEFILE',
      '$HWNDPARENT',
      '$_CLICK',
      '$_OUTDIR',
    ],
  );
const SHELL = new Map([
  ['36,36', '$WINDIR'],
  ['37,37', '$SYSDIR'],
  ['2,23', '$SMPROGRAMS'],
  ['7,24', '$SMSTARTUP'],
  ['16,25', '$DESKTOP'],
  ['11,22', '$STARTMENU'],
  ['26,26', '$QUICKLAUNCH'],
  ['5,46', '$DOCUMENTS'],
  ['20,20', '$FONTS'],
  ['21,45', '$TEMPLATES'],
  ['26,35', '$APPDATA'],
  ['28,35', '$LOCALAPPDATA'],
  ['40,40', '$PROFILE'],
  ['26,90', '$USERAPPDATA'],
  ['35,35', '$COMMONPROGRAMDATA'],
]);
const CSIDL = new Map([
  [0x02, 'PROGRAMS'],
  [0x17, 'COMMON_PROGRAMS'],
  [0x07, 'STARTUP'],
  [0x18, 'COMMON_STARTUP'],
  [0x10, 'DESKTOPDIRECTORY'],
  [0x19, 'COMMON_DESKTOPDIRECTORY'],
  [0x0b, 'STARTMENU'],
  [0x16, 'COMMON_STARTMENU'],
  [0x1a, 'APPDATA'],
  [0x23, 'COMMON_APPDATA'],
  [0x05, 'PERSONAL'],
  [0x2e, 'COMMON_DOCUMENTS'],
  [0x1c, 'LOCAL_APPDATA'],
  [0x15, 'TEMPLATES'],
  [0x14, 'FONTS'],
  [0x28, 'PROFILE'],
  [0x24, 'WINDOWS'],
  [0x25, 'SYSTEM'],
  [0x1d, 'ALTSTARTUP'],
  [0x0d, 'MYMUSIC'],
  [0x27, 'MYPICTURES'],
  [0x0e, 'MYVIDEO'],
]);
const hex2 = (v) => `0x${v.toString(16).padStart(2, '0')}`;
const OP_RETURN = 1,
  OP_CREATEDIR = 11,
  OP_EXTRACTFILE = 20,
  OP_ASSIGNVAR = 27,
  OP_READREGSTR = 54;
const DEFAULT_INSTDIR = 'C:\\Program Files\\Image-Line\\FL Studio 21';

export class Script {
  constructor(inst) {
    const { hdr, info } = readHeader(inst);
    this.hdr = hdr;
    this.info = info;
    const { blocks } = parseBlocks(hdr);
    this.blocks = blocks;
    this.so = blocks[3][0];
    this.send = blocks[4][0];
    const [eoff, num] = blocks[2];
    const es = entrySize(blocks);
    this.words = [];
    for (let i = 0; i < num; i++) {
      const row = [];
      for (let k = 0; k < es / 4; k++) row.push(hdr.readInt32LE(eoff + i * es + 4 * k));
      this.words.push(row);
    }
    this.cfIdx = this.findStr('CommonFilesDir');
    this.pfIdx = this.findStr('ProgramFilesDir');
  }

  findStr(s) {
    const i = this.hdr
      .subarray(this.so, this.send)
      .indexOf(Buffer.concat([Buffer.from(s, 'utf16le'), Buffer.alloc(2)]));
    return i < 0 ? null : Math.floor(i / 2);
  }

  /** the string at index idx of the string table, with the codes of NSIS (language, shell folder, variable, literal) decoded */
  string(idx) {
    if (idx <= 0) return '';
    const h = this.hdr;
    let pos = this.so + idx * 2;
    let out = '';
    while (pos + 2 <= h.length) {
      const u = h.readUInt16LE(pos);
      pos += 2;
      if (u === 0) break;
      if (u === 1 || u === 2 || u === 3 || u === 4) {
        const w = h.readUInt16LE(pos);
        pos += 2;
        if (u === 3) {
          const n = (w & 0x7f) | (((w >> 8) & 0x7f) << 7);
          out += n < BUILTIN.length ? BUILTIN[n] : `$v${n}`;
        } else if (u === 2) {
          out += this.shell(w & 0xff, w >> 8);
        } else if (u === 1) {
          out += `$LANG(${-((w & 0x7f) | (((w >> 8) & 0x7f) << 7)) - 1})`;
        } else {
          out += String.fromCharCode(w);
        }
      } else {
        out += String.fromCharCode(u);
      }
    }
    return out;
  }

  shell(a, b) {
    if (a & 0x80) {
      const which = a & 0x3f;
      const name = which === this.pfIdx ? 'ProgramFilesDir' : which === this.cfIdx ? 'CommonFilesDir' : `?${which}`;
      const view = a & 0x40 ? '32' : '64';
      const pretty = (which === this.pfIdx ? '$PROGRAMFILES' : '$COMMONFILES') + view;
      return `${pretty}{HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\${name},view${view},fallback='${this.string(b)}'}`;
    }
    return SHELL.get(`${a},${b}`) ?? `$SH(csidl ${CSIDL.get(a) ?? hex2(a)}/${CSIDL.get(b) ?? hex2(b)})`;
  }

  /** the sections: { i, name, flags, code, codeSize } */
  sections() {
    const [off, num] = this.blocks[1];
    const sz = Math.floor((this.blocks[2][0] - off) / num);
    const out = [];
    for (let i = 0; i < num; i++) {
      const at = off + i * sz;
      const namePtr = this.hdr.readInt32LE(at);
      out.push({
        i,
        name: namePtr ? this.string(namePtr) : '',
        flags: this.hdr.readInt32LE(at + 8),
        code: this.hdr.readInt32LE(at + 12),
        codeSize: this.hdr.readInt32LE(at + 16),
      });
    }
    return out;
  }
}

// The register index of a destination name: 0..9 for $0..$9, 10..19 for $R0..$R9, -1 for any other name.
export function registerIndex(name) {
  const m = /^\$(?:([0-9])|R([0-9]))$/.exec(name);
  if (!m) return -1;
  return m[1] !== undefined ? Number(m[1]) : 10 + Number(m[2]);
}

// The string (its NSIS tokens kept) that register regIdx holds at entry n: the nearest OP_ASSIGNVAR above n, searched up to the top of the
// section that starts at secStart. null when the search meets an opcode other than OP_ASSIGNVAR (nsis.mjs defines no opcode known not to
// write a variable, so each one may write it: the value is not guessed), when no assignment is found, or when the assignment is partial
// (a start or a length). The search is linear and does not see jump targets (nsis.mjs defines no branch opcode): a jump from before the
// assignment that lands between it and entry n is not detected, so the value is only sound for straight-line code.
export function assignedValue(script, n, secStart, regIdx) {
  for (let k = n - 1; k >= secStart; k--) {
    const w = script.words[k];
    if (w[0] !== OP_ASSIGNVAR) return null;
    if (w[1] === regIdx) return w[3] === 0 && w[4] === 0 ? script.string(w[2]) : null;
  }
  return null;
}

const ABSOLUTE_TOKEN_RE = /^\$(?:INSTDIR|OUTDIR|_OUTDIR)(?:\\|$)/i;
export const UNRESOLVED_RE = /\$(?:[0-9](?![0-9A-Za-z_])|R[0-9]|v[0-9]+|SH\(|LANG\()/;

// Outside-section code is traced within the local function, without inheriting a caller's state. A run of File and SetFileAttributes
// instructions can be longer than 16 entries; leave room for the SetOutPath and the assignments that feed it.
export const OUTSIDE_WINDOW = 64;

// The first instruction of the function that holds entry n: the one after the last OP_RETURN in [floor, n), or floor when there is none.
function functionStart(script, n, floor) {
  for (let k = n - 1; k >= floor; k--) if (script.words[k][0] === OP_RETURN) return k + 1;
  return floor;
}

const OUTSIDE_VALUE_RE = /\$(?:_OUTDIR|OUTDIR|R[0-9]|[0-9])(?![0-9A-Za-z_])/g;
const EXTERNAL_ROOT_RE =
  /^\$(?:(?:TEMP|PLUGINSDIR|WINDIR|SYSDIR|SMPROGRAMS|SMSTARTUP|DESKTOP|STARTMENU|QUICKLAUNCH|DOCUMENTS|FONTS|TEMPLATES|APPDATA|LOCALAPPDATA|PROFILE|USERAPPDATA|COMMONPROGRAMDATA)(?:\\|$)|(?:PROGRAMFILES|COMMONFILES)(?:32|64)\{|REG\()/;
const REGISTRY_ROOTS = new Map([
  [0x80000000, 'HKCR'],
  [0x80000001, 'HKCU'],
  [0x80000002, 'HKLM'],
  [0x80000003, 'HKU'],
  [0x80000005, 'HKCC'],
]);
// NSIS EW_NOP (also Goto), EW_ABORT, EW_SETFILEATTRIBUTES, EW_IFFILEEXISTS, EW_EXTRACTFILE, EW_STRCMP, EW_INTCMP.
// They don't assign variables or change $OUTDIR. This is a straight-line trace, not a model of jump targets.
const PRESERVES_PATH_STATE = new Set([2, 3, 10, 12, OP_EXTRACTFILE, 28, 30]);

// Resolve an outside-section extraction to a symbolic NSIS path. Keep registry/shell roots as such: a registry read is not
// evidence that the target is under $INSTDIR. Return null when the local trace cannot account for the path.
export function outsideExtractTarget(script, n, sections = script.sections()) {
  let floor = Math.max(0, n - OUTSIDE_WINDOW);
  for (const { code, codeSize } of sections) {
    if (codeSize > 0 && code + codeSize <= n) floor = Math.max(floor, code + codeSize);
  }
  const values = new Map();
  let outdir = null;
  const expand = (s) => {
    const result = s.replace(OUTSIDE_VALUE_RE, (v) => (v === '$OUTDIR' ? outdir : values.get(v)) ?? v);
    return UNRESOLVED_RE.test(result) || /\$_?OUTDIR\b/.test(result) ? null : result;
  };
  for (let k = functionStart(script, n, floor); k < n; k++) {
    const w = script.words[k];
    if (w[0] === OP_CREATEDIR) {
      if (w[2] === 1) outdir = expand(script.string(w[1]));
    } else if (w[0] === OP_ASSIGNVAR) {
      values.set(BUILTIN[w[1]], w[3] === 0 && w[4] === 0 ? expand(script.string(w[2])) : null);
    } else if (w[0] === OP_READREGSTR) {
      const root = REGISTRY_ROOTS.get(w[2] >>> 0);
      values.set(
        BUILTIN[w[1]],
        root && w[5] === 0 ? `$REG(${root}\\${script.string(w[3])}:${script.string(w[4])})` : null,
      );
    } else if (!PRESERVES_PATH_STATE.has(w[0])) {
      values.clear();
      outdir = null;
    }
  }
  const name = expand(script.string(script.words[n][2]));
  if (name === null) return null;
  if (EXTERNAL_ROOT_RE.test(name)) return name;
  return installPath(name, null, outdir, name);
}

// The full path of an entry: name is its destination with $INSTDIR and $OUTDIR replaced, rhs its register value (null for a plain name), origin
// the destination before that replacement (rhs, or the raw name). An absolute origin ($INSTDIR, $OUTDIR or $_OUTDIR at its start) is the path
// itself, since the replacement has already put the directory into name; the test is on origin, because a replaced $INSTDIR has no drive
// letter when instdir is relative. A relative name is under outdir (null: none known).
function installPath(name, rhs, outdir, origin) {
  const absolute = (name.includes('\\') && name.includes(':')) || ABSOLUTE_TOKEN_RE.test(origin);
  if (absolute) return name;
  if (outdir === null) return null;
  const rel = rhs === null ? name : name.replace(/^\\+/, '');
  return `${outdir.replace(/\\+$/, '')}\\${rel}`;
}

/** [entry number, full path, stream offset] for $INSTDIR files (decision 0129), in entry order.
 * Sections are read in order with $OUTDIR and $_OUTDIR carried over, assuming all earlier sections run. Functions use their local path trace. */
export function installTree(script, instdir = DEFAULT_INSTDIR) {
  let outdir = instdir,
    varOutdir = instdir;
  const sub = (s) => s.split('$_OUTDIR').join(varOutdir).split('$INSTDIR').join(instdir).split('$OUTDIR').join(outdir);
  const rows = [];
  const inSection = new Uint8Array(script.words.length);
  const secs = script.sections();
  for (const sec of secs) {
    for (let n = sec.code; n < sec.code + sec.codeSize; n++) {
      inSection[n] = 1;
      const e = script.words[n];
      const op = e[0];
      if (op === OP_CREATEDIR) {
        const p = sub(script.string(e[1]));
        if (e[2] === 1) outdir = p;
      } else if (op === OP_ASSIGNVAR && e[1] === 31) {
        if (script.string(e[2]) === '$OUTDIR') varOutdir = outdir;
      } else if (op === OP_EXTRACTFILE) {
        const raw = script.string(e[2]);
        const reg = registerIndex(raw);
        const rhs = reg >= 0 ? assignedValue(script, n, sec.code, reg) : null;
        const origin = rhs ?? raw;
        const name = sub(origin);
        if (name.includes('$PLUGINSDIR') || name.includes('$TEMP')) continue;
        const p = installPath(name, rhs, outdir, origin);
        if (p.toLowerCase().startsWith(instdir.toLowerCase() + '\\')) rows.push([n, p, e[3] >>> 0]);
      }
    }
  }
  for (let n = 0; n < script.words.length; n++) {
    const e = script.words[n];
    if (inSection[n] || e[0] !== OP_EXTRACTFILE) continue;
    const p = outsideExtractTarget(script, n, secs)?.replace(/^\$INSTDIR(?=\\|$)/, () => instdir) ?? null;
    if (p !== null && p.toLowerCase().startsWith(instdir.toLowerCase() + '\\')) rows.push([n, p, e[3] >>> 0]);
  }
  return rows.sort((a, b) => a[0] - b[0]);
}
