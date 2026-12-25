// spec/ci/parse-yaml.mjs
// Shared minimal YAML parser for GitHub Actions workflows, composite actions, Dependabot configs, and actions.lock.

/**
 * Minimal real YAML parser covering the full subset used by GitHub Actions workflows, composite
 * actions, Dependabot configs, and actions.lock (block mappings/sequences, quoted scalars,
 * literal/folded block scalars, inline flow sequences/maps, comments, and line metadata).
 */
export function parseYaml(text) {
  const rawLines = text.replace(/\r\n/g, '\n').split('\n');

  function stripComment(s) {
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      if (ch === "'" && !inDouble) {
        if (inSingle && s[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = !inSingle;
        }
      } else if (ch === '"' && !inSingle) {
        if (inDouble && ch === '"' && s[i - 1] === '\\') continue;
        inDouble = !inDouble;
      } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(s[i - 1]))) {
        return s.slice(0, i).trimEnd();
      }
    }
    return s.trimEnd();
  }

  function parseScalar(raw) {
    const s = stripComment(raw).trim();
    if (s === '' || s === 'null' || s === '~') return null;
    if (s === 'true') return true;
    if (s === 'false') return false;
    if (s === '{}') return {};
    if (s === '[]') return [];
    if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
      try {
        return JSON.parse(s);
      } catch {
        return s.slice(1, -1);
      }
    }
    if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
      return s.slice(1, -1).replace(/''/g, "'");
    }
    if (s.startsWith('[') && s.endsWith(']')) {
      const inner = s.slice(1, -1).trim();
      if (!inner) return [];
      return splitFlow(inner).map((item) => parseScalar(item));
    }
    if (s.startsWith('{') && s.endsWith('}')) {
      const inner = s.slice(1, -1).trim();
      if (!inner) return {};
      const out = {};
      for (const pair of splitFlow(inner)) {
        const idx = findColon(pair);
        if (idx === -1) throw new Error(`Invalid flow map entry: ${pair}`);
        const k = String(parseScalar(pair.slice(0, idx)));
        out[k] = parseScalar(pair.slice(idx + 1));
      }
      return out;
    }
    if (/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(s)) return Number(s);
    return s;
  }

  function splitFlow(str) {
    const parts = [];
    let cur = '';
    let inS = false;
    let inD = false;
    let depth = 0;
    for (let i = 0; i < str.length; i += 1) {
      const ch = str[i];
      if (ch === "'" && !inD) inS = !inS;
      else if (ch === '"' && !inS && str[i - 1] !== '\\') inD = !inD;
      else if (!inS && !inD) {
        if (ch === '[' || ch === '{') depth += 1;
        else if (ch === ']' || ch === '}') depth -= 1;
        else if (ch === ',' && depth === 0) {
          parts.push(cur);
          cur = '';
          continue;
        }
      }
      cur += ch;
    }
    if (cur.trim() !== '') parts.push(cur);
    return parts;
  }

  function findColon(s) {
    let inS = false;
    let inD = false;
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      if (ch === "'" && !inD) inS = !inS;
      else if (ch === '"' && !inS && s[i - 1] !== '\\') inD = !inD;
      else if (ch === ':' && !inS && !inD && (i + 1 === s.length || /\s/.test(s[i + 1]))) {
        return i;
      }
    }
    return -1;
  }

  function nextNonEmpty(from) {
    for (let i = from; i < rawLines.length; i += 1) {
      const trimmed = rawLines[i].trim();
      if (trimmed !== '' && !trimmed.startsWith('#')) return i;
    }
    return rawLines.length;
  }

  function indentOf(i) {
    const m = /^ */.exec(rawLines[i]);
    return m ? m[0].length : 0;
  }

  function parseBlockScalar(startLine, parentIndent, indicator) {
    const folded = indicator.startsWith('>');
    const chompStrip = indicator.includes('-');
    const lines = [];
    let blockIndent = null;
    let i = startLine;
    while (i < rawLines.length) {
      const line = rawLines[i];
      if (line.trim() === '') {
        lines.push('');
        i += 1;
        continue;
      }
      const ind = indentOf(i);
      if (ind <= parentIndent) break;
      if (blockIndent === null) blockIndent = ind;
      lines.push(line.slice(Math.min(blockIndent, ind)));
      i += 1;
    }
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const joined = folded ? lines.join(' ').trim() : lines.join('\n') + (chompStrip ? '' : '\n');
    return { value: joined, next: i };
  }

  function parseNode(start, minIndent) {
    const idx = nextNonEmpty(start);
    if (idx >= rawLines.length) return { value: null, next: rawLines.length };
    const ind = indentOf(idx);
    if (ind < minIndent) return { value: null, next: idx };
    const trimmed = rawLines[idx].slice(ind);
    if (trimmed === '-' || trimmed.startsWith('- ')) {
      return parseSequence(idx, ind);
    }
    return parseMapping(idx, ind);
  }

  function parseSequence(start, seqIndent) {
    const arr = [];
    let i = start;
    while (i < rawLines.length) {
      i = nextNonEmpty(i);
      if (i >= rawLines.length) break;
      const ind = indentOf(i);
      if (ind < seqIndent) break;
      if (ind > seqIndent) throw new Error(`Unexpected sequence indentation at line ${i + 1}`);
      const rest = rawLines[i].slice(ind);
      if (rest !== '-' && !rest.startsWith('- ')) break;
      const afterDash = rest.slice(1).trimStart();
      if (afterDash === '' || afterDash.startsWith('#')) {
        const child = parseNode(i + 1, seqIndent + 1);
        arr.push(child.value);
        i = child.next;
        continue;
      }
      const colonIdx = findColon(afterDash);
      if (colonIdx !== -1) {
        const itemIndent = ind + 2;
        const obj = {};
        const key = String(parseScalar(afterDash.slice(0, colonIdx)));
        const valRaw = afterDash.slice(colonIdx + 1).trim();
        const valNoComment = stripComment(valRaw).trim();
        if (/^[|>][-+0-9]*$/.test(valNoComment)) {
          const b = parseBlockScalar(i + 1, itemIndent, valNoComment);
          obj[key] = b.value;
          i = b.next;
        } else if (valNoComment === '') {
          const nextIdx = nextNonEmpty(i + 1);
          if (nextIdx < rawLines.length && indentOf(nextIdx) > itemIndent) {
            const child = parseNode(nextIdx, itemIndent + 1);
            obj[key] = child.value;
            i = child.next;
          } else {
            obj[key] = null;
            i += 1;
          }
        } else {
          obj[key] = parseScalar(valRaw);
          i += 1;
        }
        const more = parseMapping(i, itemIndent, obj);
        arr.push(more.value);
        i = more.next;
      } else {
        arr.push(parseScalar(afterDash));
        i += 1;
      }
    }
    return { value: arr, next: i };
  }

  function parseMapping(start, mapIndent, target = {}) {
    let i = start;
    while (i < rawLines.length) {
      i = nextNonEmpty(i);
      if (i >= rawLines.length) break;
      const ind = indentOf(i);
      if (ind < mapIndent) break;
      if (ind > mapIndent) throw new Error(`Unexpected mapping indentation at line ${i + 1}`);
      const content = rawLines[i].slice(ind);
      if (content === '-' || content.startsWith('- ')) break;
      const colonIdx = findColon(content);
      if (colonIdx === -1) throw new Error(`Expected key: value at line ${i + 1}: ${content}`);
      const key = String(parseScalar(content.slice(0, colonIdx)));
      const valRaw = content.slice(colonIdx + 1).trim();
      const valNoComment = stripComment(valRaw).trim();
      if (/^[|>][-+0-9]*$/.test(valNoComment)) {
        const b = parseBlockScalar(i + 1, mapIndent, valNoComment);
        target[key] = b.value;
        i = b.next;
      } else if (valNoComment === '') {
        const nextIdx = nextNonEmpty(i + 1);
        if (nextIdx < rawLines.length && indentOf(nextIdx) > mapIndent) {
          const child = parseNode(nextIdx, mapIndent + 1);
          target[key] = child.value;
          i = child.next;
        } else if (
          nextIdx < rawLines.length &&
          indentOf(nextIdx) === mapIndent &&
          (rawLines[nextIdx].slice(mapIndent) === '-' || rawLines[nextIdx].slice(mapIndent).startsWith('- '))
        ) {
          const child = parseSequence(nextIdx, mapIndent);
          target[key] = child.value;
          i = child.next;
        } else {
          target[key] = null;
          i += 1;
        }
      } else {
        target[key] = parseScalar(valRaw);
        i += 1;
      }
    }
    return { value: target, next: i };
  }

  const parsed = parseNode(0, 0);
  return parsed.value ?? {};
}
