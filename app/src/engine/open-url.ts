// Strict validation and stderr marker parser for ShellExecuteW/ShellExecuteA/ShellExecuteExW external URL requests (`fle-open-url: <url>`).
const OPEN_URL_LINE = /^(?:\[err\] )?fle-open-url: (\S+)$/;

/** Returns a normalized http:// or https:// URL string if safe to open externally, else null. Rejects javascript:, file:, data:, blob:, vbscript:, control characters, and malformed URLs. */
export function isSafeExternalUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return null;
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f) return null;
  }
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname) return null;
    return u.href;
  } catch {
    return null;
  }
}

/** Parses one engine stderr line for a `fle-open-url:` external browser request; returns the validated URL or null. */
export function parseOpenUrl(line: string): string | null {
  const m = OPEN_URL_LINE.exec(line);
  if (!m) return null;
  return isSafeExternalUrl(m[1] as string);
}
