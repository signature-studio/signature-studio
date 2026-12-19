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
const OP_CREATEDIR = 11,
  OP_EXTRACTFILE = 20,
  OP_ASSIGNVAR = 27;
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

/** [entry number, full path, stream offset] of the EXTRACTFILE entries of every section that the script puts under instdir (decision 0129). The sections run in order, so $OUTDIR and $_OUTDIR carry over from one section to the next: this assumes every earlier section runs. The section flags (sections().flags) are not checked, so a section the user may unselect is not modelled. A destination that is a register ($0..$9, $R0..$R9) takes its assignedValue before the test against instdir, so the register may be set under any $OUTDIR. A register with no value keeps its name in the path, so the caller can fail closed on it. */
export function installTree(script, instdir = DEFAULT_INSTDIR) {
  let outdir = instdir,
    varOutdir = instdir;
  const sub = (s) => s.split('$_OUTDIR').join(varOutdir).split('$INSTDIR').join(instdir).split('$OUTDIR').join(outdir);
  const rows = [];
  for (const sec of script.sections()) {
    for (let n = sec.code; n < sec.code + sec.codeSize; n++) {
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
        const name = sub(rhs ?? raw);
        if (name.includes('$PLUGINSDIR') || name.includes('$TEMP')) continue;
        const absolute = (name.includes('\\') && name.includes(':')) || (rhs !== null && ABSOLUTE_TOKEN_RE.test(rhs));
        const rel = rhs === null ? name : name.replace(/^\\+/, '');
        const p = absolute ? name : `${outdir.replace(/\\+$/, '')}\\${rel}`;
        if (p.toLowerCase().startsWith(instdir.toLowerCase() + '\\')) rows.push([n, p, e[3] >>> 0]);
      }
    }
  }
  return rows;
}
