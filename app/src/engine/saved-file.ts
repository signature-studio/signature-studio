import type { OpfsUserFiles } from './opfs-stream.ts';
import type { FromWorker } from './protocol.ts';

/**
 * A completed save goes to the page as a copy (the page offers it as a download). The page reads the copy from OPFS, so it is offered once the file's background save has landed there: a save that did not reach OPFS is not offered.
 */
export function offerSavedFile(
  files: OpfsUserFiles | undefined,
  saved: { guestPath: string; size: number },
  post: (m: FromWorker) => void,
  log: (level: 'info' | 'warn' | 'error', text: string) => void,
): void {
  const entry = files?.byGuestPath(saved.guestPath);
  if (!files || !entry) {
    log(
      'warn',
      `a completed save at ${saved.guestPath} (${saved.size} bytes) is not in the OPFS user files; it is not offered`,
    );
    return;
  }
  const name = saved.guestPath.slice(saved.guestPath.lastIndexOf('\\') + 1);
  void files.saveLanded(entry.path).then((landed) => {
    if (landed)
      post({ t: 'saved-file', guestPath: saved.guestPath, name, size: saved.size, opfsPath: '/' + entry.path });
    else log('warn', `the save at ${saved.guestPath} did not reach OPFS; it is not offered`);
  });
}
