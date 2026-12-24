// The script of an NSIS installer (its instructions, sections and strings) and the files it puts under $INSTDIR: the same reading as
// tools/nsis_script_dump.py (Script, string, entries_of_section) and lift/harness/seeds/gen_install_tree.py (walk), for the entries of FL Studio's installer.
import {
  EW_CREATEDIR,
  EW_EXTRACTFILE,
  NON_BRANCH_UNKNOWN_OPCODES,
  OP_ASSIGNVAR,
  classifyOpcode,
  entrySize,
  parseBlocks,
  readHeader,
} from './nsis.mjs';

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

const landingCache = new WeakMap();

// The jump targets of the script: a Map from each landing entry t to the operands that give it, [{ n, op, operandIndex, value }] in the order of
// the instructions. Every operand v of an unclassified opcode with 0 < v <= the number of entries is a potential jump target, even outside the
// extraction's section, except the numbers of NON_BRANCH_UNKNOWN_OPCODES (33: spec/nsis-source-evidence.tsv 用途 3). The operands of a classified
// opcode are not jumps (EW_SETFILEATTRIBUTES takes a string and attributes, spec/nsis-source-evidence.tsv 用途 2), so they add no landing.
// A jump is encoded as the entry + 1 (NSIS exec.c line 300: resolveaddr(parm0)-1, spec/nsis-source-evidence.tsv 用途 1), so the landing is t = v - 1.
// operandIndex is the index of the operand in the instruction (0..5), n the entry of the instruction, and value = t.
function landingSources(script) {
  let sources = landingCache.get(script);
  if (sources === undefined) {
    sources = new Map();
    script.words.forEach(([op, ...operands], n) => {
      if (classifyOpcode(op).cls !== 'unknown' || NON_BRANCH_UNKNOWN_OPCODES.includes(op)) return;
      operands.forEach((v, operandIndex) => {
        if (v > 0 && v <= script.words.length) {
          const t = v - 1;
          const list = sources.get(t) ?? [];
          list.push({ n, op, operandIndex, value: t });
          sources.set(t, list);
        }
      });
    });
    landingCache.set(script, sources);
  }
  return sources;
}

/** the instructions and operands that make entry t a jump target: [{ n, op, operandIndex, value }], [] when t is not one (landingSources) */
export function landingSourcesOf(script, t) {
  return landingSources(script).get(t) ?? [];
}

// The entry of the OP_ASSIGNVAR that sets register regIdx as seen at entry n: { entry, stop }. The entry is the nearest assignment above n, searched
// up to the top of the section that starts at secStart, with no distance limit. Opcodes that cannot write a register are passed over. The entry
// is null when the assignment is not resolved, and stop then gives why: '<cls>-opcode:<number>' (an opcode between the assignment and n may write
// a register; unknown-opcode:<number> for a number outside the table), 'jump-target:<entry>' (a jump of the script lands on an entry after the
// assignment up to n, so the register need not hold the assigned value on every path), 'partial-assignment' (a start or a length), or
// 'no-assignment'. Jump targets of opcodes outside the table are not known, so each of their offsets counts as a target.
export function assignmentOf(script, n, secStart, regIdx) {
  for (let k = n - 1; k >= secStart; k--) {
    const w = script.words[k];
    if (w[0] === OP_ASSIGNVAR) {
      if (w[1] !== regIdx) continue;
      if (w[3] !== 0 || w[4] !== 0) return { entry: null, stop: 'partial-assignment' };
      const targets = landingSources(script);
      for (let t = k + 1; t <= n; t++) if (targets.has(t)) return { entry: null, stop: `jump-target:${t}` };
      return { entry: k, stop: null };
    }
    const op = classifyOpcode(w[0]);
    if (op.cls !== 'a') return { entry: null, stop: `${op.cls}-opcode:${op.number}` };
  }
  return { entry: null, stop: 'no-assignment' };
}

// The result of assignmentOf for the destination raw of entry n in section sec: { entry, stop }, both null when raw is not a register.
export function registerAssignment(script, n, sec, raw) {
  const reg = registerIndex(raw);
  return reg < 0 ? { entry: null, stop: null } : assignmentOf(script, n, sec.code, reg);
}

const ABSOLUTE_TOKEN_RE = /^\$(?:INSTDIR|OUTDIR|_OUTDIR)(?:\\|$)/i;
// The FL user-data folders: a destination under one of them is not under instdir, but it is a payload of FL itself (installer-files: user-data-fl-payload).
const USER_DATA_TOKEN_RE = /^\$(?:DOCUMENTS|APPDATA|USERAPPDATA|LOCALAPPDATA)(?:\\|$)/i;
// The FL subtrees that the installer roots at a register ($0..$9, $R0..$R9, the user-data folder that FL passes in): only these four, nothing else.
const REGISTER_USER_DATA_RE = /^\$(?:[0-9]|R[0-9])\\(?:DirectWave|FPC|Harmor|Loops)\\/i;

/** [entry number, full path, stream offset, section index] of the EXTRACTFILE entries of every section that the script puts under instdir (decision 0129). The sections run in order, so $OUTDIR and $_OUTDIR carry over from one section to the next: this assumes every earlier section runs. The section flags (sections().flags) are not checked, so a section the user may unselect is not modelled. A destination that is a register ($0..$9, $R0..$R9) takes the value of its registerAssignment, with $INSTDIR, $OUTDIR and $_OUTDIR expanded at that assignment (NSIS expands them when the string is assigned, not when the file is extracted); a relative value then goes under the $OUTDIR of the extraction. An unresolved register is not in the result, whatever its $OUTDIR: its value may be a path under instdir even when $OUTDIR is not. It throws (fail closed) when unresolved is null, and is pushed to unresolved ({ n, section, raw, dir, reason }) otherwise, reason being the stop of assignmentOf. */
export function installTree(script, instdir = DEFAULT_INSTDIR, unresolved = null) {
  let outdir = instdir,
    varOutdir = instdir;
  const sub = (s) => s.split('$_OUTDIR').join(varOutdir).split('$INSTDIR').join(instdir).split('$OUTDIR').join(outdir);
  const assigned = new Map();
  const rows = [];
  for (const sec of script.sections()) {
    for (let n = sec.code; n < sec.code + sec.codeSize; n++) {
      const e = script.words[n];
      const op = e[0];
      if (op === EW_CREATEDIR) {
        const p = sub(script.string(e[1]));
        if (e[2] === 1) outdir = p;
      } else if (op === OP_ASSIGNVAR && e[1] === 31) {
        if (script.string(e[2]) === '$OUTDIR') varOutdir = outdir;
      } else if (op === OP_ASSIGNVAR) {
        assigned.set(n, sub(script.string(e[2])));
      } else if (op === EW_EXTRACTFILE) {
        const raw = script.string(e[2]);
        const a = registerAssignment(script, n, sec, raw);
        if (a.stop !== null) {
          if (unresolved === null)
            throw new Error(
              `セクション ${sec.i} の命令 ${n}: 登録変数 ${raw} の代入を解決できない（${a.stop}、fail-closed）`,
            );
          unresolved.push({ n, section: sec.i, raw, dir: outdir, reason: a.stop });
          continue;
        }
        const k = a.entry;
        const rhs = k === null ? null : script.string(script.words[k][2]);
        const name = k === null ? sub(raw) : assigned.get(k);
        if (name.includes('$PLUGINSDIR') || name.includes('$TEMP')) continue;
        const absolute = (name.includes('\\') && name.includes(':')) || ABSOLUTE_TOKEN_RE.test(rhs ?? raw);
        const rel = rhs === null ? name : name.replace(/^\\+/, '');
        const p = absolute ? name : `${outdir.replace(/\\+$/, '')}\\${rel}`;
        if (p.toLowerCase().startsWith(instdir.toLowerCase() + '\\')) rows.push([n, p, e[3] >>> 0, sec.i]);
      }
    }
  }
  return rows;
}

const OUTDIR_VAR = 22;
const UNDERSCORE_OUTDIR_VAR = 31;

// The nearest SetOutPath (OP_CREATEDIR with the flag 1) before entry n, searched down to floor: { entry, stop }. Only opcodes of class a and
// OP_ASSIGNVAR of other variables pass. entry is null when none is found, and stop then gives why: 'outdir-assigned' (an assignment to $OUTDIR),
// '<cls>-opcode:<number>' (an opcode that may change $OUTDIR; unknown-opcode:<number> for a number outside the table), 'jump-target:<entry>' (a
// jump into the range after the SetOutPath, see assignmentOf), or 'no-setoutpath'.
function setOutPathOf(script, n, floor) {
  const targets = landingSources(script);
  for (let k = n - 1; k >= floor; k--) {
    const w = script.words[k];
    if (w[0] === EW_CREATEDIR && w[2] === 1) {
      for (let t = k + 1; t <= n; t++) if (targets.has(t)) return { entry: null, stop: `jump-target:${t}` };
      return { entry: k, stop: null };
    }
    if (w[0] === OP_ASSIGNVAR) {
      if (w[1] === OUTDIR_VAR) return { entry: null, stop: 'outdir-assigned' };
      continue;
    }
    const op = classifyOpcode(w[0]);
    if (op.cls !== 'a') return { entry: null, stop: `${op.cls}-opcode:${op.number}` };
  }
  return { entry: null, stop: 'no-setoutpath' };
}

// The $_OUTDIR in effect at entry n of the code outside every section: { dir, stop }. $_OUTDIR is the $OUTDIR that the nearest
// `Assign $_OUTDIR $OUTDIR` before n saved (assignmentOf, with its stops), so dir is the $OUTDIR in effect at that assignment (outdirAt). A value
// other than $OUTDIR is not tracked here: stop 'underscore-outdir-value'.
function underscoreOutdirAt(script, n, instdir) {
  const a = assignmentOf(script, n, 0, UNDERSCORE_OUTDIR_VAR);
  if (a.entry === null) return { dir: null, stop: a.stop };
  if (script.string(script.words[a.entry][2]) !== '$OUTDIR') return { dir: null, stop: 'underscore-outdir-value' };
  return outdirAt(script, a.entry, instdir);
}

// The $OUTDIR in effect at entry n of the code outside every section: { dir, stop }. dir is the path of its SetOutPath with $INSTDIR expanded.
// When that path refers to $_OUTDIR or $OUTDIR, the $_OUTDIR (underscoreOutdirAt) or the $OUTDIR in effect at that SetOutPath is derived the same
// way and put in its place, so a chain of SetOutPath is followed. dir is null, with stop (setOutPathOf's stop, or underscoreOutdirAt's), when it
// is not derived.
function outdirAt(script, n, instdir) {
  const k = setOutPathOf(script, n, 0);
  if (k.entry === null) return { dir: null, stop: k.stop };
  let dir = script.string(script.words[k.entry][1]);
  if (/\$_OUTDIR/i.test(dir)) {
    const saved = underscoreOutdirAt(script, k.entry, instdir);
    if (saved.dir === null) return saved;
    dir = dir.split('$_OUTDIR').join(saved.dir);
  }
  if (/\$OUTDIR/i.test(dir)) {
    const outer = outdirAt(script, k.entry, instdir);
    if (outer.dir === null) return outer;
    dir = dir.split('$OUTDIR').join(outer.dir);
  }
  return { dir: dir.split('$INSTDIR').join(instdir), stop: null };
}

/** The guest (the path under instdir, without it) that the EXTRACTFILE entry n outside every section puts under instdir: { guest, stop, full }. The
 * destination is a literal name or a register (see registerAssignment), resolved as installTree does, with the $OUTDIR in effect at the SetOutPath
 * before n (a register's value at the SetOutPath before its assignment). Fail closed: guest is null when any opcode between the SetOutPath and n may
 * change $OUTDIR or a register, when a jump lands in that range, when the value refers to $_OUTDIR, $TEMP or $PLUGINSDIR, when the path is not under
 * instdir, or when a segment of it is empty, '.' or '..'. stop then gives why: the stop of assignmentOf or of setOutPathOf, or 'underscore-outdir',
 * 'underscore-outdir-value', 'temp-or-pluginsdir', 'outside-instdir' or 'unsafe-segment'. stop is '' when guest is derived. An unresolved NSIS token left in the
 * guest is not rejected here: the caller checks it with assertSafeGuest, which knows the token boundaries (a literal name such as '$100 Bill.wav').
 * A path outside instdir keeps its derived full path (not under instdir, with the tokens of the SetOutPath left as they are) in full, for the residual table:
 * stop 'outside-instdir', or 'user-data' when the path is under $DOCUMENTS, $APPDATA, $USERAPPDATA or $LOCALAPPDATA (USER_DATA_TOKEN_RE), or under a register
 * followed by DirectWave, FPC, Harmor or Loops (REGISTER_USER_DATA_RE). Its segments are checked here, 'unsafe-segment'. full is absent otherwise. A destination
 * that is a register and resolves to $TEMP or $PLUGINSDIR keeps its resolved value in full, as installTree's residual target does. Unlike installTree, a name that begins with $OUTDIR without a register is not expanded here: the absolute-path test then rejects it (fail closed). */
export function outsideSectionGuest(script, n, instdir) {
  const raw = script.string(script.words[n][2]);
  const reg = registerIndex(raw);
  let rhs = null;
  let name = raw;
  if (reg >= 0) {
    const a = assignmentOf(script, n, 0, reg);
    if (a.entry === null) return { guest: null, stop: a.stop };
    const k = a.entry;
    rhs = script.string(script.words[k][2]);
    if (/\$_OUTDIR/i.test(rhs)) return { guest: null, stop: 'underscore-outdir' };
    name = rhs;
    if (name.includes('$OUTDIR')) {
      const at = outdirAt(script, k, instdir);
      if (at.dir === null) return { guest: null, stop: at.stop };
      name = name.split('$OUTDIR').join(at.dir);
    }
  }
  name = name.split('$INSTDIR').join(instdir);
  if (/\$(?:PLUGINSDIR|TEMP)/i.test(name))
    return rhs === null
      ? { guest: null, stop: 'temp-or-pluginsdir' }
      : { guest: null, stop: 'temp-or-pluginsdir', full: name };
  const absolute =
    (name.includes('\\') && name.includes(':')) ||
    ABSOLUTE_TOKEN_RE.test(rhs ?? raw) ||
    USER_DATA_TOKEN_RE.test(rhs ?? raw);
  let full = name;
  if (!absolute) {
    const at = outdirAt(script, n, instdir);
    if (at.dir === null) return { guest: null, stop: at.stop };
    const rel = rhs === null ? name : name.replace(/^\\+/, '');
    full = `${at.dir.replace(/\\+$/, '')}\\${rel}`;
  }
  if (!full.toLowerCase().startsWith(instdir.toLowerCase() + '\\')) {
    if (!USER_DATA_TOKEN_RE.test(full) && !REGISTER_USER_DATA_RE.test(full))
      return { guest: null, stop: 'outside-instdir', full };
    if (
      full
        .split('\\')
        .slice(1)
        .some((s) => s === '' || s === '.' || s === '..')
    )
      return { guest: null, stop: 'unsafe-segment', full };
    return { guest: null, stop: 'user-data', full };
  }
  const guest = full.slice(instdir.length + 1);
  if (guest.split('\\').some((s) => s === '' || s === '.' || s === '..'))
    return { guest: null, stop: 'unsafe-segment' };
  return { guest, stop: '' };
}

/** A case-insensitive guest that occurs in multiple sections must have identical bytes in every occurrence. */
export function assertSameBytesAcrossSections(files, read) {
  const byPath = new Map();
  for (const [guest, off, section] of files) {
    const key = guest.toLowerCase();
    let group = byPath.get(key);
    if (!group) {
      group = { guest, section, multiSection: false, offsets: new Set() };
      byPath.set(key, group);
    }
    group.multiSection ||= group.section !== section;
    group.offsets.add(off);
  }
  for (const { guest, multiSection, offsets } of byPath.values()) {
    if (!multiSection || offsets.size < 2) continue;
    const [first, ...rest] = offsets;
    const bytes = read(first);
    if (rest.some((off) => !bytes.equals(read(off)))) {
      throw new Error(`複数のセクションに内容の違う同じ guest がある: ${JSON.stringify(guest)}`);
    }
  }
}
