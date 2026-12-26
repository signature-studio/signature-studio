import { describe, expect, it } from 'vitest';
import type { OpfsUserFiles } from '../../src/engine/opfs-stream.ts';
import type { FromWorker } from '../../src/engine/protocol.ts';
import { offerSavedFile } from '../../src/engine/saved-file.ts';

const GUEST = 'C:\\Users\\user\\Documents\\a.flp';
const PATH = 'Users/user/Documents/a.flp';

/** a user-files stand-in: its background save lands when `land` is called, and saveLanded waits for that as the store's does */
function filesWith(known: boolean) {
  let land!: (ok: boolean) => void;
  const landed = new Promise<boolean>((resolve) => (land = resolve));
  const calls = { saveLanded: 0 };
  const files = {
    byGuestPath: (guestPath: string) => (known && guestPath === GUEST ? { guestPath, path: PATH } : undefined),
    saveLanded: () => {
      calls.saveLanded++;
      return landed;
    },
  } as unknown as OpfsUserFiles;
  return { files, calls, land };
}

const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('offerSavedFile: a completed save is offered once its background save has reached OPFS', () => {
  it('is posted only after the save lands, with the OPFS path the page reads the copy from', async () => {
    const posted: FromWorker[] = [];
    const logged: string[] = [];
    const { files, land } = filesWith(true);
    offerSavedFile(
      files,
      { guestPath: GUEST, size: 2 },
      (m) => posted.push(m),
      (_, text) => logged.push(text),
    );
    await turn();
    expect(posted).toEqual([]);
    land(true);
    await turn();
    expect(posted).toEqual([{ t: 'saved-file', guestPath: GUEST, name: 'a.flp', size: 2, opfsPath: '/' + PATH }]);
    expect(logged).toEqual([]);
  });

  it('is not posted when the background save did not reach OPFS, and the page log says so', async () => {
    const posted: FromWorker[] = [];
    const logged: string[] = [];
    const { files, land } = filesWith(true);
    offerSavedFile(
      files,
      { guestPath: GUEST, size: 2 },
      (m) => posted.push(m),
      (_, text) => logged.push(text),
    );
    land(false);
    await turn();
    expect(posted).toEqual([]);
    expect(logged).toEqual([`the save at ${GUEST} did not reach OPFS; it is not offered`]);
  });

  it('a save of a file that is not in the OPFS user files is logged and not offered, and nothing waits for OPFS', async () => {
    const posted: FromWorker[] = [];
    const logged: string[] = [];
    const { files, calls } = filesWith(false);
    offerSavedFile(
      files,
      { guestPath: GUEST, size: 2 },
      (m) => posted.push(m),
      (_, text) => logged.push(text),
    );
    await turn();
    expect(posted).toEqual([]);
    expect(calls.saveLanded).toBe(0);
    expect(logged).toEqual([`a completed save at ${GUEST} (2 bytes) is not in the OPFS user files; it is not offered`]);
  });
});
