import { describe, expect, it } from 'vitest';
import { isSafeExternalUrl, parseOpenUrl } from '../../src/engine/open-url.ts';

describe('external browser URL validation and ShellExecute marker parser', () => {
  it('accepts valid http:// and https:// URLs', () => {
    expect(isSafeExternalUrl('https://forum.image-line.com/')).toBe('https://forum.image-line.com/');
    expect(isSafeExternalUrl('http://example.com/path?a=1&b=2#top')).toBe('http://example.com/path?a=1&b=2#top');
    expect(isSafeExternalUrl('  HTTPS://www.image-line.com/fl-studio/  ')).toBe(
      'https://www.image-line.com/fl-studio/',
    );
  });

  it('rejects non-http(s) schemes, control characters, and malformed URLs', () => {
    expect(isSafeExternalUrl('javascript:alert(1)')).toBeNull();
    expect(isSafeExternalUrl('file:///etc/passwd')).toBeNull();
    expect(isSafeExternalUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(isSafeExternalUrl('vbscript:msgbox(1)')).toBeNull();
    expect(isSafeExternalUrl('blob:https://example.com/123')).toBeNull();
    expect(isSafeExternalUrl('https://example.com/\ninjected')).toBeNull();
    expect(isSafeExternalUrl('https://example.com/a b')).toBeNull();
    expect(isSafeExternalUrl('')).toBeNull();
    expect(isSafeExternalUrl('not-a-url')).toBeNull();
    expect(isSafeExternalUrl(`https://example.com/${'a'.repeat(2100)}`)).toBeNull();
  });

  it('parses fle-open-url stderr lines with or without [err] prefix', () => {
    expect(parseOpenUrl('fle-open-url: https://forum.image-line.com/')).toBe('https://forum.image-line.com/');
    expect(parseOpenUrl('[err] fle-open-url: https://www.image-line.com/support/')).toBe(
      'https://www.image-line.com/support/',
    );
    expect(parseOpenUrl('fle-open-url: javascript:alert(1)')).toBeNull();
    expect(parseOpenUrl('fle-open-url: file://C:/Windows/cmd.exe')).toBeNull();
    expect(parseOpenUrl('fle: ShellExecuteW NOT CARRIED OUT')).toBeNull();
  });
});
