// The one rule for the key of an object under /assets/, shared by worker/index.ts (R2) and tools/assets-middleware.ts (dev server, preview), so that both refuse the same paths.
// The key is the percent-decoded path after /assets/. Refused: empty, longer than MAX_KEY_LENGTH, a backslash, an ASCII control character (0x00-0x1f, 0x7f), and any empty,
// `.` or `..` segment (so `//`, a trailing `/` and dot segments all count). Pure function, no DOM / Node / Workers types.

export const MAX_KEY_LENGTH = 1024;

export function validAssetKey(key: string): boolean {
  return (
    key !== '' &&
    key.length <= MAX_KEY_LENGTH &&
    !key.includes('\\') &&
    // oxlint-disable-next-line eslint/no-control-regex -- reject ASCII control chars in asset keys
    !/[\u0000-\u001f\u007f]/.test(key) &&
    key.split('/').every((s) => s !== '' && s !== '.' && s !== '..')
  );
}
