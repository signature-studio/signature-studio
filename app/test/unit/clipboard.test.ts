import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PageClipboard } from '../../src/engine/clipboard.ts';

// the window of the page is a stand-in: its listeners can be fired (the page adds no element and no paste listener: Issue #1482)
class FakeWindow {
  private readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  fire(type: string, ev: Record<string, unknown> = {}): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
  types(): string[] {
    return [...this.listeners.keys()];
  }
}

// a ClipboardItem stand-in: the types it holds and the blob of each type
class FakeClipboardItem {
  private readonly items: Record<string, Blob>;
  constructor(items: Record<string, Blob>) {
    this.items = items;
  }
  get types(): string[] {
    return Object.keys(this.items);
  }
  async getType(type: string): Promise<Blob> {
    const blob = this.items[type];
    if (!blob) throw new Error(`no ${type} in the item`);
    return blob;
  }
}

const permissions = (states: Record<string, string>) => ({
  query: async ({ name }: { name: string }) => ({ state: states[name] ?? 'prompt' }),
});
const flush = async (): Promise<void> => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};

function page(states: Record<string, string>, api: Record<string, unknown>) {
  vi.stubGlobal('navigator', {
    clipboard: { writeText: vi.fn(async () => undefined), ...api },
    permissions: permissions(states),
  });
  const win = new FakeWindow();
  const pc = new PageClipboard();
  pc.attach(win as unknown as Window);
  return { pc, win };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the page listens to no paste event and shows nothing (#1482)', () => {
  it('attach registers the press, key, release and focus listeners, and no paste listener', () => {
    const { win } = page({}, { readText: vi.fn() });
    expect(win.types().sort()).toEqual(['focus', 'keydown', 'pointerdown', 'pointerup']);
  });

  it('a refused read gives no text and records the reason only', async () => {
    const readText = vi.fn(async () => 'x');
    const { pc, win } = page({ 'clipboard-read': 'denied' }, { readText });
    win.fire('keydown', { code: 'KeyV' });
    expect(await pc.read()).toBeNull();
    expect(readText).not.toHaveBeenCalled();
    expect(pc.state.refusal).toBe('clipboard-read: denied');
  });
});

describe('the questions about the formats (#1406): they read nothing', () => {
  it('under prompt with nothing known, the clipboard is said to hold text, and no read or prompt is made', async () => {
    const readText = vi.fn(async () => 'text');
    const { pc } = page({ 'clipboard-read': 'prompt' }, { readText, read: vi.fn() });
    expect(await pc.probe()).toBe(true);
    expect(readText).not.toHaveBeenCalled();
  });

  it('under granted with nothing known, a question reads nothing either', async () => {
    const readText = vi.fn(async () => 'text');
    const { pc } = page({ 'clipboard-read': 'granted' }, { readText });
    expect(await pc.probe()).toBe(true);
    expect(readText).not.toHaveBeenCalled();
  });

  it('under denied, the clipboard is said to hold no text', async () => {
    const readText = vi.fn(async () => 'text');
    const { pc } = page({ 'clipboard-read': 'denied' }, { readText });
    expect(await pc.probe()).toBe(false);
    expect(readText).not.toHaveBeenCalled();
  });

  it('the text the page knows decides the question, before the permission does', async () => {
    const { pc } = page({ 'clipboard-read': 'denied' }, { readText: vi.fn() });
    await pc.write('12.5');
    expect(await pc.probe()).toBe(true);
    await pc.write('');
    expect(await pc.probe()).toBe(false);
  });
});

describe('a paste: GetClipboardData reads the clipboard through readText', () => {
  it('Ctrl+V (a key, then the engine asks) reads the clipboard text', async () => {
    const readText = vi.fn(async () => 'fl-text');
    const { pc, win } = page({ 'clipboard-read': 'granted' }, { readText });
    win.fire('keydown', { code: 'KeyV' });
    expect(await pc.read()).toBe('fl-text');
    expect(readText).toHaveBeenCalledOnce();
    expect(pc.state.lastRead).toBe('fl-text');
  });

  it('a paste from the menu (a left click, then the engine asks) reads the clipboard text', async () => {
    const readText = vi.fn(async () => 'menu');
    const { pc, win } = page({ 'clipboard-read': 'granted' }, { readText });
    win.fire('pointerup', { button: 0 });
    expect(await pc.read()).toBe('menu');
    expect(readText).toHaveBeenCalledOnce();
  });

  it('a key after a right release is not the right-click question: Ctrl+V after a right click reads', async () => {
    const readText = vi.fn(async () => 'paste');
    const { pc, win } = page({ 'clipboard-read': 'granted' }, { readText });
    win.fire('pointerup', { button: 2 });
    win.fire('keydown', { code: 'KeyV' });
    expect(await pc.read()).toBe('paste');
    expect(readText).toHaveBeenCalledOnce();
  });

  it('a read the browser fails gives no text and names the failure', async () => {
    const readText = vi.fn(async () => {
      throw Object.assign(new Error('Document is not focused.'), { name: 'NotAllowedError' });
    });
    const { pc, win } = page({ 'clipboard-read': 'granted' }, { readText });
    win.fire('pointerup', { button: 0 });
    expect(await pc.read()).toBeNull();
    expect(pc.state.lastRead).toBeNull();
    expect(pc.state.refusal).toMatch(/NotAllowedError: Document is not focused/);
  });

  it('a browser without a Clipboard API gives no text and records it', async () => {
    vi.stubGlobal('navigator', { permissions: permissions({}) });
    const pc = new PageClipboard();
    pc.attach(new FakeWindow() as unknown as Window);
    expect(await pc.probe()).toBe(false);
    expect(await pc.read()).toBeNull();
    await pc.write('x');
    expect(pc.state.refusal).toMatch(/no Clipboard API/);
    expect(pc.state.writes).toBe(1);
  });
});

describe("FL's right-click question (#1406): nothing is read", () => {
  it('after a right button release, GetClipboardData reads nothing: the known text, or a number under prompt', async () => {
    const readText = vi.fn(async () => 'secret');
    const { pc, win } = page({ 'clipboard-read': 'prompt' }, { readText, read: vi.fn() });
    win.fire('pointerup', { button: 2 });
    expect(await pc.read()).toBe('0');
    expect(readText).not.toHaveBeenCalled();
    expect(pc.state.refusal).toBeNull();
  });

  it('the known text answers the question', async () => {
    const readText = vi.fn(async () => 'secret');
    const { pc, win } = page({ 'clipboard-read': 'granted' }, { readText });
    await pc.write('12');
    win.fire('pointerup', { button: 2 });
    expect(await pc.read()).toBe('12');
    expect(readText).not.toHaveBeenCalled();
  });

  it('a right-click question under denied gives no text and reads nothing', async () => {
    const readText = vi.fn(async () => 'x');
    const { pc, win } = page({ 'clipboard-read': 'denied' }, { readText });
    win.fire('pointerup', { button: 2 });
    expect(await pc.read()).toBeNull();
    expect(readText).not.toHaveBeenCalled();
  });

  it('the question is over after a moment: a later read is a paste', async () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const readText = vi.fn(async () => 'later');
    const { pc, win } = page({ 'clipboard-read': 'granted' }, { readText });
    win.fire('pointerup', { button: 2 });
    now += 1600;
    expect(await pc.read()).toBe('later');
    expect(readText).toHaveBeenCalledOnce();
  });
});

describe('the permission is asked at the load (#1482)', () => {
  it('under prompt, the page calls readText once at its load (the browser asks the person)', async () => {
    const readText = vi.fn(async () => 'first');
    const { pc } = page({ 'clipboard-read': 'prompt' }, { readText });
    await pc.start();
    expect(readText).toHaveBeenCalledOnce();
    expect(pc.state.refusal).toBeNull();
  });

  it('under granted, the load reads the text the page knows (and a focus reads it again)', async () => {
    const readText = vi.fn(async () => 'kept');
    const { pc, win } = page({ 'clipboard-read': 'granted' }, { readText });
    await pc.start();
    expect(readText).toHaveBeenCalledOnce();
    win.fire('focus');
    await flush();
    expect(readText).toHaveBeenCalledTimes(2);
  });

  it('under prompt, a focus reads nothing (the request is not repeated)', async () => {
    const readText = vi.fn(async () => 'x');
    const { pc, win } = page({ 'clipboard-read': 'prompt' }, { readText });
    await pc.start();
    win.fire('focus');
    await flush();
    expect(readText).toHaveBeenCalledOnce();
  });

  it('under denied, the load asks for nothing', async () => {
    const readText = vi.fn(async () => 'x');
    const { pc } = page({ 'clipboard-read': 'denied' }, { readText });
    await pc.start();
    expect(readText).not.toHaveBeenCalled();
  });

  it('a request the browser refuses at the load (no focus) is made again at the first press or key, once', async () => {
    const readText = vi.fn(async () => {
      throw Object.assign(new Error('Document is not focused.'), { name: 'NotAllowedError' });
    });
    const { pc, win } = page({ 'clipboard-read': 'prompt' }, { readText });
    await pc.start();
    expect(readText).toHaveBeenCalledOnce();
    expect(pc.state.refusal).toMatch(/NotAllowedError/);
    win.fire('pointerdown', { button: 0 });
    await flush();
    expect(readText).toHaveBeenCalledTimes(2);
    win.fire('keydown', { code: 'KeyA' });
    win.fire('pointerdown', { button: 0 });
    await flush();
    expect(readText).toHaveBeenCalledTimes(2);
  });

  it('a right press makes no request (#1503): the one refused at the load waits for a left press or a key', async () => {
    const readText = vi.fn(async () => {
      throw Object.assign(new Error('Document is not focused.'), { name: 'NotAllowedError' });
    });
    const { pc, win } = page({ 'clipboard-read': 'prompt' }, { readText });
    await pc.start();
    win.fire('pointerdown', { button: 2 });
    win.fire('pointerup', { button: 2 });
    await flush();
    expect(readText).toHaveBeenCalledOnce();
    expect(await pc.read()).toBe('0');
    expect(readText).toHaveBeenCalledOnce();
    win.fire('pointerdown', { button: 0 });
    await flush();
    expect(readText).toHaveBeenCalledTimes(2);
  });

  it('under granted, a focus while the right button is down reads nothing (#1503)', async () => {
    const readText = vi.fn(async () => 'kept');
    const { pc, win } = page({ 'clipboard-read': 'granted' }, { readText });
    await pc.start();
    win.fire('pointerdown', { button: 2 });
    win.fire('focus');
    await flush();
    expect(readText).toHaveBeenCalledOnce();
    win.fire('pointerup', { button: 2 });
    win.fire('focus');
    await flush();
    expect(readText).toHaveBeenCalledTimes(2);
  });

  it('refresh records both permission states, and "unknown" when the browser has no Permissions API', async () => {
    const { pc } = page({ 'clipboard-read': 'prompt', 'clipboard-write': 'granted' }, {});
    await pc.refresh();
    expect(pc.state.readPermission).toBe('prompt');
    expect(pc.state.writePermission).toBe('granted');
    vi.stubGlobal('navigator', { clipboard: { readText: vi.fn(), writeText: vi.fn() } });
    const other = new PageClipboard();
    await other.refresh();
    expect(other.state.readPermission).toBe('unknown');
    expect(other.state.writePermission).toBe('unknown');
  });
});

describe('Copy (#1389) and its refusal, silent', () => {
  it('a write the browser refuses is not made; a granted write is made, its text recorded, and the text is known to the questions', async () => {
    const writeText = vi.fn(async () => undefined);
    const { pc } = page({ 'clipboard-write': 'denied' }, { writeText });
    await pc.write('FLEX (FL)');
    expect(writeText).not.toHaveBeenCalled();
    expect(pc.state.refusal).toBe('clipboard-write: denied');
    expect(pc.state.lastWritten).toBe('FLEX (FL)');
    vi.stubGlobal('navigator', {
      clipboard: { readText: vi.fn(), writeText },
      permissions: permissions({ 'clipboard-write': 'granted', 'clipboard-read': 'denied' }),
    });
    await pc.write('FLEX (FL)');
    expect(writeText).toHaveBeenCalledWith('FLEX (FL)');
    expect(pc.state.refusal).toBeNull();
    expect(pc.state.writes).toBe(2);
    expect(await pc.probe()).toBe(true);
  });

  it('a write the browser fails names the failure in state.refusal only', async () => {
    const writeText = vi.fn(async () => {
      throw Object.assign(new Error('not focused'), { name: 'NotAllowedError' });
    });
    const { pc } = page({ 'clipboard-write': 'granted' }, { writeText });
    await pc.write('x');
    expect(pc.state.refusal).toMatch(/NotAllowedError: not focused/);
  });
});

// the PNG the engine made of a CF_DIB (its bytes are what the page writes: the page reads and decodes nothing)
const pngBytes = (): Uint8Array => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("the engine's Copy of a bitmap (CF_DIB): the PNG is written as an image/png ClipboardItem through navigator.clipboard.write", () => {
  it('the PNG bytes are written as an image/png ClipboardItem, and no text is written', async () => {
    vi.stubGlobal('ClipboardItem', FakeClipboardItem);
    const writeText = vi.fn(async () => undefined);
    const write = vi.fn(async (_items: FakeClipboardItem[]) => undefined);
    const { pc } = page({ 'clipboard-write': 'granted' }, { writeText, write });
    const png = pngBytes();
    await pc.writePng(png);
    expect(write).toHaveBeenCalledOnce();
    const [items] = write.mock.calls[0];
    expect(items).toHaveLength(1);
    expect(items[0].types).toEqual(['image/png']);
    const blob = await items[0].getType('image/png');
    expect(blob.type).toBe('image/png');
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(png);
    expect(writeText).not.toHaveBeenCalled();
    expect(pc.state.writes).toBe(1);
    expect(pc.state.writePermission).toBe('granted');
    expect(pc.state.refusal).toBeNull();
  });

  it('a denied write is not made, and the reason is kept without a throw', async () => {
    vi.stubGlobal('ClipboardItem', FakeClipboardItem);
    const write = vi.fn(async (_items: FakeClipboardItem[]) => undefined);
    const { pc } = page({ 'clipboard-write': 'denied' }, { write });
    await expect(pc.writePng(pngBytes())).resolves.toBeUndefined();
    expect(write).not.toHaveBeenCalled();
    expect(pc.state.refusal).toBe('clipboard-write: denied');
  });

  it('a write the browser fails names the failure in state.refusal only', async () => {
    vi.stubGlobal('ClipboardItem', FakeClipboardItem);
    const write = vi.fn(async (_items: FakeClipboardItem[]) => {
      throw Object.assign(new Error('not focused'), { name: 'NotAllowedError' });
    });
    const { pc } = page({ 'clipboard-write': 'granted' }, { write });
    await expect(pc.writePng(pngBytes())).resolves.toBeUndefined();
    expect(pc.state.refusal).toMatch(/NotAllowedError: not focused/);
  });

  it('a browser without the image write, or without ClipboardItem, makes no call and keeps the reason', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn() }, permissions: permissions({}) });
    const pc = new PageClipboard();
    await pc.writePng(pngBytes());
    expect(pc.state.refusal).toMatch(/no Clipboard API/);
    const write = vi.fn(async (_items: unknown[]) => undefined);
    vi.stubGlobal('navigator', { clipboard: { write }, permissions: permissions({}) });
    vi.stubGlobal('ClipboardItem', undefined);
    await pc.writePng(pngBytes());
    expect(pc.state.refusal).toMatch(/no ClipboardItem/);
    expect(write).not.toHaveBeenCalled();
  });

  it('the text path is unchanged next to the bitmap path: text goes through writeText only, the PNG through write only', async () => {
    vi.stubGlobal('ClipboardItem', FakeClipboardItem);
    const readText = vi.fn(async () => 'unused');
    const writeText = vi.fn(async () => undefined);
    const write = vi.fn(async (_items: FakeClipboardItem[]) => undefined);
    const read = vi.fn(async () => [imageItem(pngBytes())]);
    const { pc } = page(
      { 'clipboard-read': 'granted', 'clipboard-write': 'granted' },
      { readText, writeText, write, read },
    );
    await pc.write('12.5');
    expect(writeText).toHaveBeenCalledOnce();
    expect(writeText).toHaveBeenCalledWith('12.5');
    expect(write).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    await pc.writePng(pngBytes());
    expect(writeText).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
    expect(readText).not.toHaveBeenCalled();
    expect(pc.state.lastWritten).toBe('12.5');
    expect(pc.state.writes).toBe(2);
    expect(await pc.probe()).toBe(false);
    expect(await pc.probePng()).toBe(true);
  });

  it('after a Copy of a bitmap the clipboard holds no text: the text question says no, and the image question says yes', async () => {
    vi.stubGlobal('ClipboardItem', FakeClipboardItem);
    const write = vi.fn(async (_items: FakeClipboardItem[]) => undefined);
    const { pc } = page(
      { 'clipboard-read': 'denied', 'clipboard-write': 'granted' },
      { write, readText: vi.fn(), read: vi.fn() },
    );
    await pc.write('old text');
    expect(await pc.probe()).toBe(true);
    await pc.writePng(pngBytes());
    expect(await pc.probe()).toBe(false);
    expect(await pc.probePng()).toBe(true);
    await pc.write('new text');
    expect(await pc.probePng()).toBe(false);
  });
});

// the image of the clipboard: a ClipboardItem of image/png, as navigator.clipboard.read gives it
const imageItem = (png: Uint8Array) =>
  new FakeClipboardItem({ 'image/png': new Blob([png.slice()], { type: 'image/png' }) });

describe("the engine's Paste of a bitmap (CF_DIB): the image/png item is read through navigator.clipboard.read", () => {
  it('the image/png item of the clipboard is answered as its bytes, and the image question says yes', async () => {
    const readText = vi.fn(async () => 'unused');
    const read = vi.fn(async () => [imageItem(pngBytes())]);
    const { pc } = page({ 'clipboard-read': 'granted' }, { readText, read });
    expect(await pc.readPng()).toEqual(pngBytes());
    expect(read).toHaveBeenCalledOnce();
    expect(readText).not.toHaveBeenCalled();
    expect(pc.state.refusal).toBeNull();
    expect(await pc.probePng()).toBe(true);
  });

  it('a clipboard with no image gives no bytes, silently, and the image question says no', async () => {
    const read = vi.fn(async () => [new FakeClipboardItem({ 'text/plain': new Blob(['x']) })]);
    const { pc } = page({ 'clipboard-read': 'granted' }, { read });
    expect(await pc.readPng()).toBeNull();
    expect(pc.state.refusal).toBeNull();
    expect(await pc.probePng()).toBe(false);
  });

  it('a denied read makes no call and keeps the reason only', async () => {
    const read = vi.fn(async () => [imageItem(pngBytes())]);
    const { pc } = page({ 'clipboard-read': 'denied' }, { read });
    expect(await pc.readPng()).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(pc.state.refusal).toBe('clipboard-read: denied');
  });

  it('a read the browser refuses gives no bytes and names the failure', async () => {
    const read = vi.fn(async () => {
      throw Object.assign(new Error('Document is not focused.'), { name: 'NotAllowedError' });
    });
    const { pc } = page({ 'clipboard-read': 'granted' }, { read });
    expect(await pc.readPng()).toBeNull();
    expect(pc.state.refusal).toMatch(/NotAllowedError: Document is not focused/);
  });

  it('a browser without the image read gives no bytes and records it', async () => {
    vi.stubGlobal('navigator', { clipboard: { readText: vi.fn() }, permissions: permissions({}) });
    const pc = new PageClipboard();
    expect(await pc.readPng()).toBeNull();
    expect(pc.state.refusal).toMatch(/no Clipboard API/);
    expect(await pc.probePng()).toBe(false);
  });

  it('the image question under prompt with nothing known reads nothing and says no: an unknown image is no image', async () => {
    const read = vi.fn(async () => [imageItem(pngBytes())]);
    const { pc } = page({ 'clipboard-read': 'prompt' }, { read });
    expect(await pc.probePng()).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it("FL's right-click question reads no image, and the text path is not touched by it", async () => {
    const read = vi.fn(async () => [imageItem(pngBytes())]);
    const readText = vi.fn(async () => 'secret');
    const { pc, win } = page({ 'clipboard-read': 'granted' }, { read, readText });
    win.fire('pointerup', { button: 2 });
    expect(await pc.readPng()).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(readText).not.toHaveBeenCalled();
  });

  it('a text read after an image read is the text path as before: readText only, no item is read again', async () => {
    const read = vi.fn(async () => [imageItem(pngBytes())]);
    const readText = vi.fn(async () => 'fl-text');
    const { pc, win } = page({ 'clipboard-read': 'granted' }, { read, readText });
    await pc.readPng();
    win.fire('keydown', { code: 'KeyV' });
    expect(await pc.read()).toBe('fl-text');
    expect(readText).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
  });
});

describe('the text path reads the text only: no item of the clipboard is read at the load, a paste or a focus (#1389, #1482)', () => {
  it('under granted, the load, a paste (Ctrl+V) and a focus call readText and never navigator.clipboard.read', async () => {
    const read = vi.fn(async () => [imageItem(pngBytes())]);
    const readText = vi.fn(async () => 'fl-text');
    const { pc, win } = page({ 'clipboard-read': 'granted' }, { read, readText });
    await pc.start();
    win.fire('keydown', { code: 'KeyV' });
    expect(await pc.read()).toBe('fl-text');
    win.fire('focus');
    await flush();
    expect(readText).toHaveBeenCalledTimes(3);
    expect(read).not.toHaveBeenCalled();
    expect(pc.state.refusal).toBeNull();
  });

  it('under prompt, a paste from the menu calls readText only', async () => {
    const read = vi.fn(async () => [imageItem(pngBytes())]);
    const readText = vi.fn(async () => 'menu');
    const { pc, win } = page({ 'clipboard-read': 'prompt' }, { read, readText });
    win.fire('pointerup', { button: 0 });
    expect(await pc.read()).toBe('menu');
    expect(readText).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
  });
});

// a ClipboardItem of text, as navigator.clipboard.read gives it when the clipboard holds text only
const textItem = (text: string) => new FakeClipboardItem({ 'text/plain': new Blob([text], { type: 'text/plain' }) });

describe('the image state follows the clipboard (probePng): a text Copy, a refused read or a right click does not pin it', () => {
  it('under granted, the load reads no item: a text-only clipboard is not reported as a bitmap, and the image question reads the types', async () => {
    const read = vi.fn(async () => [textItem('x')]);
    const { pc } = page({ 'clipboard-read': 'granted' }, { read, readText: vi.fn(async () => 'x') });
    await pc.start();
    expect(read).not.toHaveBeenCalled();
    expect(await pc.probePng()).toBe(false);
    expect(read).toHaveBeenCalledOnce();
  });

  it('an image copied outside FL is seen by the next image question (under granted), and a focus reads no item', async () => {
    let items = [textItem('x')];
    const read = vi.fn(async () => items);
    const { pc, win } = page({ 'clipboard-read': 'granted' }, { readText: vi.fn(async () => 'x'), read });
    await pc.start();
    expect(await pc.probePng()).toBe(false);
    items = [imageItem(pngBytes())];
    win.fire('focus');
    await flush();
    expect(read).toHaveBeenCalledOnce();
    expect(await pc.probePng()).toBe(true);
  });

  it('the image question under granted reads the types again: a text Copy and an image copied outside FL are both seen', async () => {
    let items = [imageItem(pngBytes())];
    const { pc } = page(
      { 'clipboard-read': 'granted', 'clipboard-write': 'granted' },
      { readText: vi.fn(async () => ''), read: vi.fn(async () => items), writeText: vi.fn(async () => undefined) },
    );
    await pc.write('12');
    items = [textItem('12')];
    expect(await pc.probePng()).toBe(false);
    items = [imageItem(pngBytes())];
    expect(await pc.probePng()).toBe(true);
  });

  it('an image read earlier is not kept once the clipboard holds text: the next image question says so', async () => {
    let items = [imageItem(pngBytes())];
    const { pc } = page(
      { 'clipboard-read': 'granted' },
      { readText: vi.fn(async () => ''), read: vi.fn(async () => items) },
    );
    expect(await pc.readPng()).toEqual(pngBytes());
    expect(await pc.probePng()).toBe(true);
    items = [textItem('later')];
    expect(await pc.probePng()).toBe(false);
  });

  it('under prompt, an image read earlier is not kept once a text paste gives text: the next image question says no, and reads no item', async () => {
    const read = vi.fn(async () => [imageItem(pngBytes())]);
    const readText = vi.fn(async () => 'later');
    const { pc, win } = page({ 'clipboard-read': 'prompt' }, { read, readText });
    expect(await pc.readPng()).toEqual(pngBytes());
    expect(await pc.probePng()).toBe(true);
    win.fire('pointerup', { button: 0 });
    expect(await pc.read()).toBe('later');
    expect(await pc.probePng()).toBe(false);
    expect(read).toHaveBeenCalledOnce();
  });

  it('a refused read of the item types leaves the image unknown: the question says no, and no reason is kept', async () => {
    let refuse = false;
    const read = vi.fn(async () => {
      if (refuse) throw Object.assign(new Error('Document is not focused.'), { name: 'NotAllowedError' });
      return [imageItem(pngBytes())];
    });
    const { pc } = page({ 'clipboard-read': 'granted' }, { readText: vi.fn(async () => ''), read });
    expect(await pc.probePng()).toBe(true);
    refuse = true;
    expect(await pc.probePng()).toBe(false);
    expect(pc.state.refusal).toBeNull();
  });

  it('under prompt, neither the load, a focus nor the image question reads an item', async () => {
    const read = vi.fn(async () => [imageItem(pngBytes())]);
    const { pc, win } = page({ 'clipboard-read': 'prompt' }, { read, readText: vi.fn(async () => 'x') });
    await pc.start();
    win.fire('focus');
    await flush();
    expect(await pc.probePng()).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it('a text read refused at the load makes no image read either, and the image question says no', async () => {
    const read = vi.fn(async () => [imageItem(pngBytes())]);
    const readText = vi.fn(async () => {
      throw Object.assign(new Error('Document is not focused.'), { name: 'NotAllowedError' });
    });
    const { pc } = page({ 'clipboard-read': 'prompt' }, { read, readText });
    await pc.start();
    expect(read).not.toHaveBeenCalled();
    expect(await pc.probePng()).toBe(false);
  });

  it('an image question while the right button is down, or just after its release, reads no item (#1503)', async () => {
    const read = vi.fn(async () => [imageItem(pngBytes())]);
    const { pc, win } = page({ 'clipboard-read': 'granted' }, { read, readText: vi.fn(async () => 'x') });
    await pc.start();
    win.fire('pointerdown', { button: 2 });
    expect(await pc.probePng()).toBe(false);
    win.fire('pointerup', { button: 2 });
    expect(await pc.probePng()).toBe(false);
    expect(read).not.toHaveBeenCalled();
    win.fire('keydown', { code: 'KeyA' });
    expect(await pc.probePng()).toBe(true);
    expect(read).toHaveBeenCalledOnce();
  });
});
