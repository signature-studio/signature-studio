import { describe, expect, it } from 'vitest';
import { guestUserFiles, type UserFileRequest } from '../../src/engine/guest-user-files.ts';

type JspiHost = { Suspending?: unknown; promising?: unknown };

function withoutJspi(run: () => void): void {
  const host = WebAssembly as unknown as JspiHost;
  const saved = { Suspending: host.Suspending, promising: host.promising };
  delete host.Suspending;
  delete host.promising;
  try {
    run();
  } finally {
    host.Suspending = saved.Suspending;
    host.promising = saved.promising;
  }
}

describe('guest thread user-file calls', () => {
  it('refuse at once without JSPI and post nothing to the engine Worker', () => {
    withoutJspi(() => {
      const sent: UserFileRequest[] = [];
      const files = guestUserFiles((message) => sent.push(message));
      expect(files.imports.ss_js_opfs_create(0, 0)).toBe(-1);
      expect(files.imports.ss_js_opfs_move(0, 0, 0, 0)).toBe(0);
      expect(files.imports.ss_js_opfs_io(1, 0, 0n, 0, 0)).toBe(0);
      expect(files.profileRecord(0, 0)).toBe(0);
      expect(sent).toEqual([]);
    });
  });
});
