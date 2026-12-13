// HTTP helpers shared by the dev/preview middleware (tools/assets-middleware.ts) and the Cloudflare Worker (worker/index.ts).
// Pure functions, no DOM / Node / Workers types. Range semantics: RFC 9110 section 14 (single byte range; everything else is ignored, which the RFC allows).

export type RangeResult =
  | { kind: 'none' }
  | { kind: 'partial'; start: number; end: number }
  | { kind: 'unsatisfiable' };

// The numbers are BigInt: a digit string of any length is compared exactly (leading zeros are fine, a number past the size is clamped).
export function parseRange(header: string | null | undefined, size: number): RangeResult {
  if (!header) return { kind: 'none' };
  const trimmed = header.trim();
  const eq = trimmed.indexOf('=');
  if (eq < 0 || trimmed.slice(0, eq).trim().toLowerCase() !== 'bytes') return { kind: 'none' };
  const spec = trimmed.slice(eq + 1).trim();
  if (spec.includes(',')) return { kind: 'none' };
  const dash = spec.indexOf('-');
  if (dash < 0 || spec.indexOf('-', dash + 1) >= 0) return { kind: 'none' };
  const a = spec.slice(0, dash).trim();
  const b = spec.slice(dash + 1).trim();
  if ((a !== '' && !/^\d+$/.test(a)) || (b !== '' && !/^\d+$/.test(b))) return { kind: 'none' };
  if (a === '' && b === '') return { kind: 'none' };
  const n = BigInt(size);
  if (a === '') {
    const suffix = BigInt(b);
    if (suffix === 0n || n === 0n) return { kind: 'unsatisfiable' };
    return { kind: 'partial', start: suffix >= n ? 0 : Number(n - suffix), end: size - 1 };
  }
  const first = BigInt(a);
  if (b !== '' && BigInt(b) < first) return { kind: 'none' };
  if (first >= n) return { kind: 'unsatisfiable' };
  const last = b === '' || BigInt(b) > n - 1n ? n - 1n : BigInt(b);
  return { kind: 'partial', start: Number(first), end: Number(last) };
}

const stripWeak = (t: string): string => t.trim().replace(/^W\//, '');

// If-None-Match uses the weak comparison (RFC 9110 section 13.1.2). `*` matches any existing representation.
export function ifNoneMatchHit(header: string | null | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  const want = stripWeak(etag);
  return header.split(',').some((t) => stripWeak(t) === want);
}

// If-Range (RFC 9110 section 13.1.5): a validator that must match for the Range to apply. Only strong ETags are compared here.
export function ifRangeAllows(header: string | null | undefined, etag: string): boolean {
  if (!header) return true;
  const t = header.trim();
  if (t.startsWith('W/')) return false;
  return t === etag;
}
