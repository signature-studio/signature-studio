import { hasJspi } from './jspi.ts';

// Only the engine Worker owns the access handles. The pthread sends wasm addresses,
// not file contents, and keeps its stack/buffers live until the owner replies.
export interface UserFileImports {
  ss_js_opfs_entry(id: number, path: number, size: number, modified: number): number;
  ss_js_opfs_create(ptr: number, len: number): number | Promise<number>;
  ss_js_opfs_move(src: number, srcLen: number, ptr: number, len: number): number | Promise<number>;
  ss_js_opfs_io(op: number, id: number, offset: bigint, ptr: number, len: number): number | Promise<number>;
}

type UserFileArgs =
  | { name: 'ss_js_opfs_entry'; args: Parameters<UserFileImports['ss_js_opfs_entry']> }
  | { name: 'ss_js_opfs_create'; args: Parameters<UserFileImports['ss_js_opfs_create']> }
  | { name: 'ss_js_opfs_move'; args: Parameters<UserFileImports['ss_js_opfs_move']> }
  | { name: 'ss_js_opfs_io'; args: Parameters<UserFileImports['ss_js_opfs_io']> }
  | { name: 'profile-record'; args: [ptr: number, len: number] };

export type UserFileRequest = UserFileArgs & { t: 'user-file'; reply: Int32Array<SharedArrayBuffer> };

export function userFileFailure(name: UserFileRequest['name']): number {
  return name === 'ss_js_opfs_create' ? -1 : 0;
}

export function guestUserFiles(send: (message: UserFileRequest) => void) {
  const reply = new Int32Array(new SharedArrayBuffer(8));
  const call = (request: UserFileArgs): number => {
    // The engine Worker answers only while it can yield (JSPI); without it a wait here could never end.
    if (!hasJspi()) return userFileFailure(request.name);
    Atomics.store(reply, 0, 0);
    try {
      send({ t: 'user-file', reply, ...request });
      Atomics.wait(reply, 0, 0);
      return Atomics.load(reply, 1);
    } catch {
      return userFileFailure(request.name);
    }
  };
  return {
    imports: {
      ss_js_opfs_entry: (...args) => call({ name: 'ss_js_opfs_entry', args }),
      ss_js_opfs_create: (...args) => call({ name: 'ss_js_opfs_create', args }),
      ss_js_opfs_move: (...args) => call({ name: 'ss_js_opfs_move', args }),
      ss_js_opfs_io: (...args) => call({ name: 'ss_js_opfs_io', args }),
    } satisfies UserFileImports,
    // The owner must copy the record and enqueue it before the guest reuses its buffer.
    profileRecord: (ptr: number, len: number) => call({ name: 'profile-record', args: [ptr, len] }),
  };
}
