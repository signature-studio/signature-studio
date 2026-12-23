// The page's side of the engine's clipboard (#1389, #1406, #1482). The Clipboard API is the only way the page touches the clipboard: navigator.clipboard.writeText (the engine's Copy)
// and navigator.clipboard.readText (the engine's Paste). The engine's Copy of a bitmap (CF_DIB) goes out as the PNG the engine made of it (image/png) through navigator.clipboard.write with a ClipboardItem (writePng).
// The engine's Paste of a bitmap asks for the operating system's image: the page answers with its image/png item (navigator.clipboard.read: readPng), which the engine decodes.
// A question about the image (probePng) reads the types of the clipboard's items, and only under 'granted' (no image is fetched); the text path never reads them.
// Under 'prompt' the question reads nothing either and answers with the image the page knows (read or copied), so an image paste does not start a request by itself: the browser's
// request is made for the text (at the load, or again at the first press or key, #1482). Once the permission is 'granted' the question reads the types again, as above.
// There is no paste event, no hidden input, no execCommand and no notice: a refused read or write is silent (the reason is kept in state.refusal).
// The engine asks three kinds of question, and the page answers each one by what it is:
//  - a paste: Ctrl+V reaches the engine as a key (keymap.ts cancels the browser's own paste), and a paste from the menu is a click; both are a GetClipboardData, which reads
//    navigator.clipboard.readText() and answers with its text (or nothing when the browser refuses).
//  - a question about the formats (IsClipboardFormatAvailable, CountClipboardFormats, EnumClipboardFormats: probe()) reads nothing (#1406): the text the page knows decides.
//  - a GetClipboardData right after a right button release is FL's right-click question (the knob's menu checks its value): it reads nothing either (#1406). It gets the text
//    the page knows; with none it gets PLACEHOLDER (a 'denied' page gets no text).
// The permission (#1482): at the page's load the browser's state of 'clipboard-read' is read; under 'prompt' (and under 'granted', which keeps the text the page knows up to date)
// readText is called once, which asks the person under 'prompt'. A request the browser refuses (the document has no focus, ...) is made again at the first left press or key.
// Under 'granted' the text is read again when the window gets the focus, unless the right button is down. A right click never reads or asks (#1503).
// The browser decides what the page may do: navigator.permissions gives the state of 'clipboard-read' and 'clipboard-write'. The engine is not stopped by any of this.

export type ClipboardPermission = 'clipboard-read' | 'clipboard-write';

/** what the page knows of the clipboard: the browser's state of each permission ('unknown' when the browser does not tell), the calls made, the text last written and last read
 *  (and when the last read was asked, performance.now() of the page), and the reason of the last refusal (kept, never shown; null: none) */
export interface ClipboardState {
  readPermission: string;
  writePermission: string;
  writes: number;
  reads: number;
  probes: number;
  lastWritten: string | null;
  lastRead: string | null;
  lastReadAt: number | null;
  refusal: string | null;
}

const NO_API = 'This browser has no Clipboard API (navigator.clipboard).';
const NO_ITEM = 'This browser has no ClipboardItem.';
const WRITE_DENIED = 'clipboard-write: denied';
const READ_DENIED = 'clipboard-read: denied';
/** the image's type in the Clipboard API: a ClipboardItem of this type is written */
const IMAGE_TYPE = 'image/png';
/** the text a question's answer gets when the page knows no text and reads none: a number, which FL's value check takes */
const PLACEHOLDER = '0';
/** a GetClipboardData this soon after a right button release is FL's right-click question, not a paste */
const QUESTION_MS = 1500;

const describe = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

/** the browser's state of a permission, or 'unknown' when the browser has no Permissions API or does not know the name */
async function permissionState(name: ClipboardPermission): Promise<string> {
  try {
    const p = await navigator.permissions.query({ name } as unknown as PermissionDescriptor);
    return p.state;
  } catch {
    return 'unknown';
  }
}

export class PageClipboard {
  readonly state: ClipboardState = {
    readPermission: 'unknown',
    writePermission: 'unknown',
    writes: 0,
    reads: 0,
    probes: 0,
    lastWritten: null,
    lastRead: null,
    lastReadAt: null,
    refusal: null,
  };
  /** the text the page knows: a read's text, a Copy's text ('' after a Copy of a bitmap: the clipboard holds no text; null: none yet) */
  private known: string | null = null;
  /** whether the page knows the clipboard holds an image: the item types of a question or a read, a Copy of a bitmap (true). null: not known (before any of them, after a Copy
   *  of text, after a text read, or after a refused read); an unknown image is answered as no image */
  private knownImage: boolean | null = null;
  private lastButton: { button: number; at: number } | null = null;
  /** the request made at the load was refused by the browser: the first left press or key makes it again (once) */
  private askAgain = false;
  /** the right button is down (pressed, not yet released): nothing is read meanwhile (#1503) */
  private rightDown = false;

  /** the page's listeners: the right button's release (the question's clock), a press or key that ends a question, and the window's focus */
  attach(win: Window): void {
    win.addEventListener(
      'pointerdown',
      (e) => {
        this.lastButton = null;
        this.rightDown = e.button === 2;
        if (!this.rightDown) void this.firstAction();
      },
      true,
    );
    win.addEventListener(
      'pointerup',
      (e) => {
        this.lastButton = { button: e.button, at: performance.now() };
        this.rightDown = false;
      },
      true,
    );
    win.addEventListener(
      'keydown',
      () => {
        this.lastButton = null;
        void this.firstAction();
      },
      true,
    );
    win.addEventListener('focus', () => {
      void this.onFocus();
    });
  }

  /** at the page's load: the state of 'clipboard-read'; under 'prompt' or 'granted' readText is called (under 'prompt' the browser asks the person) */
  async start(): Promise<void> {
    this.state.readPermission = await permissionState('clipboard-read');
    if (this.state.readPermission !== 'prompt' && this.state.readPermission !== 'granted') return;
    const ok = await this.readKnown();
    this.askAgain = !ok && this.state.readPermission === 'prompt';
  }

  /** the browser's state of both permissions, for the record (each call asks again when it needs the answer) */
  async refresh(): Promise<void> {
    this.state.readPermission = await permissionState('clipboard-read');
    this.state.writePermission = await permissionState('clipboard-write');
  }

  /** the engine's Copy: the text goes to the operating system's clipboard */
  async write(text: string): Promise<void> {
    this.state.writes++;
    this.state.lastWritten = text;
    const api = navigator.clipboard;
    if (!api || typeof api.writeText !== 'function') {
      this.state.refusal = NO_API;
      return;
    }
    this.state.writePermission = await permissionState('clipboard-write');
    if (this.state.writePermission === 'denied') {
      this.state.refusal = WRITE_DENIED;
      return;
    }
    try {
      await api.writeText(text);
      this.known = text;
      this.knownImage = null;
      this.state.refusal = null;
    } catch (e) {
      this.state.refusal = `the browser did not take the text (${describe(e)})`;
    }
  }

  /** the engine's Copy of a bitmap (CF_DIB): the PNG the engine made of it goes to the operating system's clipboard as a ClipboardItem of image/png
   *  (navigator.clipboard.write). A refused write is silent (the reason is kept in state.refusal) */
  async writePng(png: Uint8Array): Promise<void> {
    this.state.writes++;
    const api = navigator.clipboard;
    if (!api || typeof api.write !== 'function') {
      this.state.refusal = NO_API;
      return;
    }
    if (typeof ClipboardItem !== 'function') {
      this.state.refusal = NO_ITEM;
      return;
    }
    this.state.writePermission = await permissionState('clipboard-write');
    if (this.state.writePermission === 'denied') {
      this.state.refusal = WRITE_DENIED;
      return;
    }
    try {
      await api.write([new ClipboardItem({ [IMAGE_TYPE]: new Blob([png.slice()], { type: IMAGE_TYPE }) })]);
      this.known = '';
      this.knownImage = true;
      this.state.refusal = null;
    } catch (e) {
      this.state.refusal = `the browser did not take the image (${describe(e)})`;
    }
  }

  /** a question about the formats: whether the clipboard holds text. It reads no content: the text the page knows decides, else the permission */
  async probe(): Promise<boolean> {
    this.state.probes++;
    const api = navigator.clipboard;
    if (!api || typeof api.readText !== 'function') return false;
    if (this.known !== null) return this.known.length > 0;
    this.state.readPermission = await permissionState('clipboard-read');
    return this.state.readPermission !== 'denied';
  }

  /** a question about the formats: whether the clipboard holds an image. Under 'granted' the types of the clipboard's items are read again (no image is fetched), unless the right
   *  button is down or a right-click question is asked (#1503); otherwise the image the page knows decides, and an unknown image is no image */
  async probePng(): Promise<boolean> {
    this.state.probes++;
    const api = navigator.clipboard;
    if (!api || typeof api.read !== 'function') return false;
    if (!this.rightDown && !this.isQuestion() && (await permissionState('clipboard-read')) === 'granted') {
      await this.refreshImage();
    }
    return this.knownImage === true;
  }

  /** the engine's GetClipboardData of a bitmap (CF_DIB): the clipboard's image/png item (navigator.clipboard.read), as its bytes. A right-click question reads nothing.
   *  null when the browser gives no image (the reason is kept in state.refusal) */
  async readPng(): Promise<Uint8Array | null> {
    this.state.reads++;
    if (this.isQuestion()) return null;
    const api = navigator.clipboard;
    if (!api || typeof api.read !== 'function') {
      this.state.refusal = NO_API;
      return null;
    }
    this.state.readPermission = await permissionState('clipboard-read');
    if (this.state.readPermission === 'denied') {
      this.state.refusal = READ_DENIED;
      return null;
    }
    try {
      const item = (await api.read()).find((it) => it.types.includes(IMAGE_TYPE));
      this.knownImage = item !== undefined;
      this.state.refusal = null;
      if (!item) return null;
      return new Uint8Array(await (await item.getType(IMAGE_TYPE)).arrayBuffer());
    } catch (e) {
      this.state.refusal = `the browser did not give the clipboard image (${describe(e)})`;
      return null;
    }
  }

  /** the engine's GetClipboardData of the text: FL's right-click question (the known text, or PLACEHOLDER: nothing is read), else a paste: readText. null when the browser
   *  gives no text (the reason is kept in state.refusal) */
  async read(): Promise<string | null> {
    this.state.reads++;
    this.state.lastReadAt = performance.now();
    if (this.isQuestion()) {
      if (this.known !== null) return this.known.length > 0 ? this.known : null;
      return (await permissionState('clipboard-read')) === 'denied' ? null : PLACEHOLDER;
    }
    const api = navigator.clipboard;
    if (!api || typeof api.readText !== 'function') {
      this.state.refusal = NO_API;
      return null;
    }
    this.state.readPermission = await permissionState('clipboard-read');
    if (this.state.readPermission === 'denied') {
      this.state.lastRead = null;
      this.state.refusal = READ_DENIED;
      return null;
    }
    try {
      const text = await api.readText();
      this.state.lastRead = text;
      this.known = text;
      this.knownImage = null;
      this.state.refusal = null;
      return text;
    } catch (e) {
      this.state.lastRead = null;
      this.state.refusal = `the browser did not give the clipboard text (${describe(e)})`;
      return null;
    }
  }

  /** the last button released was the right one, a moment ago, and no press or key came since: the engine asks for the text as FL's right-click menu does */
  private isQuestion(): boolean {
    return (
      this.lastButton !== null && this.lastButton.button === 2 && performance.now() - this.lastButton.at < QUESTION_MS
    );
  }

  /** readText: the answer is the text the page knows. false: the browser refused it (the reason is kept) */
  private async readKnown(): Promise<boolean> {
    const api = navigator.clipboard;
    if (!api || typeof api.readText !== 'function') return false;
    try {
      this.known = await api.readText();
      return true;
    } catch (e) {
      this.state.refusal = `the browser did not give the clipboard text (${describe(e)})`;
      return false;
    }
  }

  /** the image state from the types of the clipboard's items (navigator.clipboard.read): only the types are looked at, no image is taken. A refused read makes the
   *  state unknown, silently */
  private async refreshImage(): Promise<void> {
    const api = navigator.clipboard;
    if (!api || typeof api.read !== 'function') return;
    try {
      this.knownImage = (await api.read()).some((item) => item.types.includes(IMAGE_TYPE));
    } catch {
      this.knownImage = null;
    }
  }

  /** the first left press or key of the page: a request the browser refused at the load is made again, once, when the permission is still 'prompt' */
  private async firstAction(): Promise<void> {
    if (!this.askAgain) return;
    this.askAgain = false;
    if ((await permissionState('clipboard-read')) === 'prompt') await this.readKnown();
  }

  /** the window got the focus: under 'granted' the text the page knows is read again, unless the right button is down (a right click reads nothing, #1503) */
  private async onFocus(): Promise<void> {
    this.state.readPermission = await permissionState('clipboard-read');
    if (this.state.readPermission === 'granted' && !this.rightDown) await this.readKnown();
  }
}
