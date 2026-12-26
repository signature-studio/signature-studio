import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { attachDesktopDrop } from '../../src/input/drop.ts';

// A desktop element of 960 x 540 CSS px at (100, 50), as in pointer-dom.test.ts; the drop listeners run on events built here
const rect = { left: 100, top: 50, width: 960, height: 540 };
const screen1080 = { width: 1920, height: 1080 };

// a file as the browser gives it: the name, and a count of every read of its content (the page must read none)
class FakeFile {
  reads = 0;
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
  text(): Promise<string> {
    this.reads++;
    return Promise.resolve('');
  }
  arrayBuffer(): Promise<ArrayBuffer> {
    this.reads++;
    return Promise.resolve(new ArrayBuffer(0));
  }
}

function drag(
  type: 'dragover' | 'drop',
  o: { types?: string[]; files?: FakeFile[]; clientX?: number; clientY?: number } = {},
): Event & Record<string, unknown> {
  const e = new Event(type, { cancelable: true }) as Event & Record<string, unknown>;
  // in a dragover the browser lists the types but gives no file yet (the files come with the drop)
  const dataTransfer = { types: o.types ?? ['Files'], files: o.files ?? [] };
  Object.assign(e, { clientX: o.clientX ?? 0, clientY: o.clientY ?? 0, dataTransfer });
  return e;
}

function make(enabled = true, screen: () => { width: number; height: number } = () => screen1080) {
  const el = new EventTarget();
  const sent: [number, number, string[]][] = [];
  const on = { enabled };
  const detach = attachDesktopDrop(el as unknown as HTMLElement, {
    enabled: () => on.enabled,
    dropFiles: (x, y, names) => sent.push([x, y, names]),
    rect: () => rect,
    screen,
  });
  return { el, sent, detach, on };
}

describe('attachDesktopDrop', () => {
  it('a file drop goes to the engine at the screen point of the drop, with the file names in the order of the drop', () => {
    const { el, sent } = make();
    const a = new FakeFile('kick.wav'),
      b = new FakeFile('song.flp');
    const e = drag('drop', { files: [a, b], clientX: 100 + 479, clientY: 50 + 299 });
    el.dispatchEvent(e);
    expect(sent).toEqual([[958, 598, ['kick.wav', 'song.flp']]]);
    expect(e.defaultPrevented).toBe(true);
  });

  it('the screen point is the mouse mapping: the view is scaled to the guest screen, and a point past its edge is clamped to it', () => {
    const small = make(true, () => ({ width: 1280, height: 720 }));
    small.el.dispatchEvent(drag('drop', { files: [new FakeFile('a.wav')], clientX: 100 + 479, clientY: 50 + 299 }));
    small.el.dispatchEvent(drag('drop', { files: [new FakeFile('b.wav')], clientX: 100 + 960, clientY: 50 + 540 }));
    expect(small.sent).toEqual([
      [638, 398, ['a.wav']],
      [1279, 719, ['b.wav']],
    ]);
  });

  it('only the names go to the engine: the page reads no file content', () => {
    const { el } = make();
    const files = [new FakeFile('a.wav'), new FakeFile('b.wav')];
    el.dispatchEvent(drag('drop', { files, clientX: 300, clientY: 200 }));
    expect(files.map((f) => f.reads)).toEqual([0, 0]);
  });

  it('dragover of a drag with files is cancelled, so the browser does not open the file', () => {
    const { el, sent } = make();
    const e = drag('dragover', { clientX: 300, clientY: 200 });
    el.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(sent).toEqual([]);
  });

  it('a drag without files is not cancelled at dragover, and a drop of it is ignored: nothing is sent', () => {
    const { el, sent } = make();
    const over = drag('dragover', { types: ['text/plain'], clientX: 300, clientY: 200 });
    el.dispatchEvent(over);
    const dropped = drag('drop', { types: ['text/plain'], clientX: 300, clientY: 200 });
    el.dispatchEvent(dropped);
    expect([over.defaultPrevented, dropped.defaultPrevented]).toEqual([false, false]);
    expect(sent).toEqual([]);
  });

  it('a file drop is cancelled, and not sent, while the engine cannot take input', () => {
    const { el, sent, on } = make();
    on.enabled = false;
    const e = drag('drop', { files: [new FakeFile('a.wav')], clientX: 300, clientY: 200 });
    el.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(sent).toEqual([]);
  });

  it('a file drop without any file to name is cancelled and not sent', () => {
    const { el, sent } = make();
    const e = drag('drop', { files: [], clientX: 300, clientY: 200 });
    el.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(sent).toEqual([]);
  });

  it('detach removes the listeners', () => {
    const { el, sent, detach } = make();
    detach();
    const over = drag('dragover', { clientX: 300, clientY: 200 });
    el.dispatchEvent(over);
    el.dispatchEvent(drag('drop', { files: [new FakeFile('a.wav')], clientX: 300, clientY: 200 }));
    expect(over.defaultPrevented).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe('a file drop on the desktop is a possible project edit, as a press in the engine is (WEB-05)', () => {
  const main = readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8');

  it('the page marks the project edited and syncs the leave guard before the files go to the engine', () => {
    const body = /dropFiles: \(x, y, names\) => \{([^}]*)\}/.exec(main)?.[1] ?? '';
    const statements = body
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('//'));
    expect(statements).toEqual(['projectEdits.edited();', 'syncLeaveGuard();', 'client.dropFiles(x, y, names);']);
  });
});
