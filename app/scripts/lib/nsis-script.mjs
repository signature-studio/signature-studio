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
// The installer's scratch folders ($PLUGINSDIR, $TEMP). Word-bounded: $TEMPLATES is a persistent user folder, not scratch.
export const INSTALLER_ONLY_RE = /\$(?:PLUGINSDIR|TEMP)(?![0-9A-Za-z_])/i;
// A destination that starts with a NSIS variable other than a register ($0-$9, $R0-$R9), such as $TEMPLATES or $APPDATA, is not under $INSTDIR. It is left to the residual inventory.
const NON_INSTDIR_HEAD_RE = /^\$(?!\d|R\d)[A-Za-z_]/i;
// A register ($0-$9, $R0-$R9) followed by more text, such as $0\x.bin. Only a bare register is resolved (by the caller, from its StrCpy); this is left to the residual inventory and never written with the variable in its guest path.
const REGISTER_PREFIX_RE = /^\$(?:[0-9]|R[0-9])(?![0-9A-Za-z_]).+$/i;
// A bare register as the whole destination ($0-$9, $R0-$R9): the caller takes its path from the StrCpy before it (see registerSource).
const BARE_REGISTER_RE = /^\$(?:([0-9])|R([0-9]))$/;
// A StrCpy source anchored to a directory variable ($INSTDIR\, $OUTDIR\, $_OUTDIR\): resolved like a direct destination of the same form.
const ANCHORED_DIR_RE = /^\$(?:INSTDIR|_?OUTDIR)\\/i;
// A NSIS variable token left in a resolved path, anywhere in it: a built-in ($0, $R0, $INSTDIR, $TEMPLATES, ...), a user variable from index 32 ($v40, as
// Script.string writes it), or a shell folder / language / registry form ($SH(...), $LANG(...)). Word-bounded: $100 Bill.wav is a literal name.
const NSIS_BUILTIN_TOKEN_RE = new RegExp(
  `\\$(?:(?:${[...BUILTIN, ...SHELL.values()]
    .map((t) => t.slice(1))
    .concat('PROGRAMFILES(?:32|64)?', 'COMMONFILES(?:32|64)?')
    .join('|')})(?![0-9A-Za-z_])|v[0-9]+(?![0-9A-Za-z_])|(?:SH|LANG)\\()`,
  'i',
);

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

/** the text that the register regIdx takes from the straight-line StrCpy before the entry n (at most 4 entries back, through CREATEDIR only), or null */
export function registerSource(script, n, secStart, regIdx) {
  for (let k = n - 1; k >= Math.max(secStart, n - 4); k--) {
    const w = script.words[k];
    if (!w) break;
    if (w[0] === OP_ASSIGNVAR && w[1] === regIdx && w[3] === 0 && w[4] === 0) return script.string(w[2]);
    if (w[0] !== OP_CREATEDIR) break;
  }
  return null;
}

/** The walk of the section 0 that puts files under instdir (decision 0129): rows [entry number, full path, stream offset] and skippedTargets
 *  (entry number -> the $TEMP or $PLUGINSDIR path that a bare register was set to). A bare register takes its path from the StrCpy before it
 *  (registerSource): an $INSTDIR or $OUTDIR path is taken with its variables substituted, a relative one is under the current $OUTDIR. A destination that cannot be resolved (no StrCpy,
 *  an absolute path, or a NSIS built-in variable left in the path) is left out: it goes to the residual inventory, never to a guest path with a variable in it. */
export function walkInstallTree(script, instdir = DEFAULT_INSTDIR) {
  const sec0 = script.sections().find((s) => s.i === 0);
  const first = sec0.code,
    size = sec0.codeSize;
  let outdir = instdir,
    varOutdir = instdir;
  const sub = (s) => s.split('$_OUTDIR').join(varOutdir).split('$INSTDIR').join(instdir).split('$OUTDIR').join(outdir);
  const rows = [];
  const skippedTargets = new Map();
  for (let n = first; n < first + size; n++) {
    const e = script.words[n];
    const op = e[0];
    if (op === OP_CREATEDIR) {
      const p = sub(script.string(e[1]));
      if (e[2] === 1) outdir = p;
    } else if (op === OP_ASSIGNVAR && e[1] === 31) {
      if (script.string(e[2]) === '$OUTDIR') varOutdir = outdir;
    } else if (op === OP_EXTRACTFILE) {
      const rawName = script.string(e[2]);
      const name = sub(rawName);
      if (INSTALLER_ONLY_RE.test(name) || NON_INSTDIR_HEAD_RE.test(name) || REGISTER_PREFIX_RE.test(name)) continue;
      const reg = BARE_REGISTER_RE.exec(name);
      let p;
      if (reg) {
        const raw = registerSource(script, n, first, reg[1] !== undefined ? Number(reg[1]) : 10 + Number(reg[2]));
        if (raw === null) continue;
        const anchored = ANCHORED_DIR_RE.test(raw);
        const src = anchored ? sub(raw) : raw;
        if (INSTALLER_ONLY_RE.test(src)) {
          skippedTargets.set(n, src);
          continue;
        }
        if (anchored) p = src;
        else if (src.includes(':') || NON_INSTDIR_HEAD_RE.test(src)) continue;
        else p = `${outdir.replace(/\\+$/, '')}\\${src.replace(/^\\+/, '')}`;
      } else {
        p =
          ANCHORED_DIR_RE.test(rawName) || (name.includes('\\') && name.includes(':'))
            ? name
            : `${outdir.replace(/\\+$/, '')}\\${name}`;
      }
      if (NSIS_BUILTIN_TOKEN_RE.test(p)) continue;
      if (p.toLowerCase().startsWith(instdir.toLowerCase() + '\\')) rows.push([n, p, e[3] >>> 0]);
    }
  }
  return { rows, skippedTargets };
}

/** [entry number, full path, stream offset] of the walk (walkInstallTree): the resolved paths, never a register or a $TEMP path */
export function installTree(script, instdir = DEFAULT_INSTDIR) {
  return walkInstallTree(script, instdir).rows;
}

/** the string at idx, or '' when idx is not a string of the table (a guard for the entries that are read straight down) */
export function safeScriptString(script, idx) {
  if (!Number.isInteger(idx) || idx <= 0 || script.so + idx * 2 >= script.send) return '';
  return script.string(idx);
}
