// The file manager's state rules (explorer.ts) without a page: the window is not built and the DOM is a minimal stand-in, so the listings and the tree are driven by hand.
// A navigation, a tree drawing or a paste that a newer one has overtaken must not change what the window shows.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Explorer, STATUS_SHOW_MS } from '../../src/files/explorer.ts';
import type { FsEntry, OpfsFs } from '../../src/files/opfs.ts';

interface Fake {
  tag: string;
  attrs: Record<string, string>;
  kids: unknown[];
  dataset: Record<string, string>;
  classList: { add(...c: string[]): void; remove(...c: string[]): void; toggle(c: string, on?: boolean): void };
  textContent: string;
  hidden: boolean;
  disabled: boolean;
  max: string;
  value: string;
  setAttribute(k: string, v: string): void;
  append(...k: unknown[]): void;
  replaceChildren(...k: unknown[]): void;
  addEventListener(): void;
}

const fakeNode = (tag: string): Fake => {
  const n: Fake = {
    tag,
    attrs: {},
    kids: [],
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {} },
    textContent: '',
    hidden: false,
    disabled: false,
    max: '',
    value: '',
    setAttribute(k, v) {
      n.attrs[k] = v;
    },
    append(...k) {
      n.kids.push(...k);
    },
    replaceChildren(...k) {
      n.kids = [...k];
    },
    addEventListener() {},
  };
  return n;
};

/** the parts of Explorer the tests reach: the state, and the methods that draw the page (the page is not built here) */
interface Internals {
  cwd: string;
  entries: FsEntry[];
  selected: Set<string>;
  clipboard: { mode: 'copy' | 'cut'; paths: string[] } | null;
  log: string[];
  dom: Record<string, Fake>;
  navigate(p: string): Promise<void>;
  paste(): Promise<void>;
  say(text: string, error?: boolean): void;
  render(): void;
  renderButtons(): void;
  renderTree(): Promise<void>;
  refresh(): Promise<void>;
  withProgress<T>(fn: () => Promise<T>, what: string): Promise<T | undefined>;
}

function explorer(fs: Record<string, unknown>): Internals {
  vi.spyOn(Explorer.prototype as unknown as { build(): void }, 'build').mockImplementation(() => {});
  const ex = new Explorer(fakeNode('div') as unknown as HTMLElement, fs as unknown as OpfsFs, { close() {} });
  const x = ex as unknown as Internals;
  x.dom.status = fakeNode('div');
  vi.spyOn(x, 'renderButtons').mockImplementation(() => {});
  return x;
}

function deferred<T>(): { promise: Promise<T>; resolve(v: T): void; reject(e: unknown): void } {
  let resolve: (v: T) => void = () => {};
  let reject: (e: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const file = (name: string): FsEntry => ({ name, path: `/${name}`, kind: 'file', size: 0, modified: 0 });

beforeEach(() => {
  vi.stubGlobal('document', {
    createElement: (tag: string) => fakeNode(tag),
    createDocumentFragment: () => fakeNode('#fragment'),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('navigate: a listing the person no longer waits for', () => {
  it('does not replace the folder the window shows with a listing that a newer navigation has overtaken', async () => {
    const slow = deferred<FsEntry[]>();
    const x = explorer({
      list: (p: string) => (p === '/slow' ? slow.promise : Promise.resolve([file('fast.wav')])),
      fillStats: async () => {},
    });
    vi.spyOn(x, 'renderTree').mockResolvedValue(undefined);
    const render = vi.spyOn(x, 'render').mockImplementation(() => {});
    const older = x.navigate('/slow');
    await x.navigate('/fast');
    slow.resolve([file('old.wav')]);
    await older;
    expect(x.cwd).toBe('/fast');
    expect(x.entries.map((e) => e.name)).toEqual(['fast.wav']);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('a failure of an overtaken listing is not reported, and does not send the navigation to the parent folder', async () => {
    const failing = deferred<FsEntry[]>();
    const list = vi.fn((p: string) => (p === '/gone/deep' ? failing.promise : Promise.resolve([file('ok.wav')])));
    const x = explorer({ list, fillStats: async () => {} });
    vi.spyOn(x, 'renderTree').mockResolvedValue(undefined);
    vi.spyOn(x, 'render').mockImplementation(() => {});
    const older = x.navigate('/gone/deep');
    await x.navigate('/ok');
    failing.reject(new Error('the folder is gone'));
    await older;
    expect(x.log).toEqual([]);
    expect(list.mock.calls.map((c) => c[0])).toEqual(['/gone/deep', '/ok']);
    expect(x.cwd).toBe('/ok');
  });
});

describe('renderTree: a tree drawn while a newer one is being drawn', () => {
  it('is dropped, so the tree shows the newer drawing', async () => {
    const gate = deferred<string[]>();
    let slow = true;
    const x = explorer({
      stat: async () => null,
      subdirs: async (p: string) => (p !== '/' ? [] : slow ? gate.promise : ['Fresh']),
    });
    const drawn: Fake[] = [];
    x.dom.tree = fakeNode('div');
    x.dom.tree.replaceChildren = (...k: unknown[]) => {
      drawn.push(k[0] as Fake);
    };
    const first = x.renderTree();
    await new Promise((r) => setTimeout(r, 0));
    slow = false;
    await x.renderTree();
    gate.resolve(['Stale']);
    await first;
    expect(drawn.length).toBe(1);
    expect(drawn[0]!.kids.map((k) => (k as Fake).attrs['data-path'])).toEqual(['/', '/Fresh']);
  });
});

describe('paste: the folder is the one shown when the paste was asked for', () => {
  it('writes every item into that folder, even when the person navigates away during the paste', async () => {
    const copies: [string, string, string][] = [];
    const x = explorer({
      findCI: async () => null,
      stat: async () => null,
      freeName: async (_dir: string, name: string) => name,
      copy: async (src: string, dir: string, name: string) => {
        copies.push([src, dir, name]);
        x.cwd = '/elsewhere';
        return `${dir}/${name}`;
      },
    });
    vi.spyOn(x, 'refresh').mockResolvedValue(undefined);
    x.dom.progress = fakeNode('div');
    x.cwd = '/dest';
    x.clipboard = { mode: 'copy', paths: ['/src/a.wav', '/src/b.wav'] };
    await x.paste();
    expect(copies).toEqual([
      ['/src/a.wav', '/dest', 'a.wav'],
      ['/src/b.wav', '/dest', 'b.wav'],
    ]);
    expect(x.log.at(-1)).toMatch(/Copy: 2 files written/);
  });
});

describe('refresh: a listing a newer navigation overtook keeps no selection', () => {
  it('does not carry the names selected in the folder before into the newer one', async () => {
    const slow = deferred<FsEntry[]>();
    const x = explorer({
      list: (p: string) => (p === '/a' ? slow.promise : Promise.resolve([file('f.wav')])),
      fillStats: async () => {},
    });
    vi.spyOn(x, 'renderTree').mockResolvedValue(undefined);
    vi.spyOn(x, 'render').mockImplementation(() => {});
    x.cwd = '/a';
    x.selected.add('f.wav');
    const older = x.refresh();
    await x.navigate('/b');
    slow.resolve([file('f.wav')]);
    await older;
    expect(x.cwd).toBe('/b');
    expect(x.selected.size).toBe(0);
  });
});

describe('say: the status line clears itself (a message does not stay on the screen)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('clears the text and the error mark STATUS_SHOW_MS after the message', () => {
    const x = explorer({});
    x.say('Copied 2 items.', true);
    expect(x.dom.status!.textContent).toBe('Copied 2 items.');
    expect(x.dom.status!.dataset.error).toBe('1');
    vi.advanceTimersByTime(STATUS_SHOW_MS - 1);
    expect(x.dom.status!.textContent).toBe('Copied 2 items.');
    vi.advanceTimersByTime(1);
    expect(x.dom.status!.textContent).toBe('');
    expect(x.dom.status!.dataset.error).toBe('0');
  });

  it('a newer message gets its own time: the older timer does not clear it early', () => {
    const x = explorer({});
    x.say('first');
    vi.advanceTimersByTime(STATUS_SHOW_MS - 100);
    x.say('second');
    vi.advanceTimersByTime(STATUS_SHOW_MS - 100);
    expect(x.dom.status!.textContent).toBe('second');
    vi.advanceTimersByTime(100);
    expect(x.dom.status!.textContent).toBe('');
  });
});

describe('withProgress: a failed operation is not reported as a cancel', () => {
  it('gives nothing back and leaves the reason on the status line, as the last log entry', async () => {
    const x = explorer({ fillStats: async () => {} });
    x.dom.progress = fakeNode('div');
    vi.spyOn(x, 'refresh').mockResolvedValue(undefined);
    const out = await x.withProgress(async () => {
      throw new Error('The zip unpacks to more than 40 bytes (limit).');
    }, 'unpack zip');
    expect(out).toBeUndefined();
    expect(x.log.at(-1)).toMatch(/^unpack zip: .*more than 40 bytes/);
    expect(x.dom.status!.dataset.error).toBe('1');
  });

  it('gives back what the operation returned, a cancelled one included', async () => {
    const x = explorer({ fillStats: async () => {} });
    x.dom.progress = fakeNode('div');
    vi.spyOn(x, 'refresh').mockResolvedValue(undefined);
    const out = await x.withProgress(async () => ({ cancelled: true }), 'unpack zip');
    expect(out).toEqual({ cancelled: true });
  });
});
