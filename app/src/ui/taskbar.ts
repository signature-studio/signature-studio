// Decision 0272: the page's end of the engine's taskbar entry (lift/runtime/ss_input.h ss_win_taskbar_buttons / ss_input_host_syscommand, decision 0267). On Windows a minimized window is brought back
// by its button on the taskbar, which sends the window WM_SYSCOMMAND(SC_RESTORE). The virtual machine has no taskbar, so the page shows ONE button while the engine says that a window is minimized and has a
// taskbar button (the Worker reads ss_g3_taskbar_iconic and posts the window's number when it changes; a build without the export posts nothing, and then no button is ever shown). A press gives the engine a
// `syscmd` raw event, which travels the road every input travels (the ring, the IdleDriver, ss_g3_taskbar_syscommand at the engine's idle). The page names no window: the number is the engine's own.
import { IN, SC, type RawInput } from '../input/events.ts';

/** the part of a <button> this class uses (a test gives an object of its own) */
/** what the engine says when no window is minimized (ss_g3_taskbar_iconic returns 0) */
export const NO_WINDOW = 0;

export interface RestoreButton {
  hidden: boolean | string;
  addEventListener(type: 'click', listener: () => void): void;
}

/** Lazily mounts `#taskbar` + `#taskbar-restore` into `container` only while visible, keeping static HTML free of hidden chrome. */
export function createLazyTaskbarButton(container: HTMLElement): RestoreButton {
  let isHidden: boolean | string = true;
  let wrap: HTMLDivElement | null = null;
  const listeners: (() => void)[] = [];
  const mount = (): void => {
    if (wrap) return;
    const doc = container.ownerDocument;
    const div = doc.createElement('div');
    div.id = 'taskbar';
    div.setAttribute('role', 'status');
    const btn = doc.createElement('button');
    btn.id = 'taskbar-restore';
    btn.type = 'button';
    btn.lang = 'ja';
    btn.title = 'Restore the minimized window';
    btn.textContent = '最小化されたウィンドウを元に戻す';
    for (const fn of listeners) btn.addEventListener('click', fn);
    div.append(btn);
    container.append(div);
    wrap = div;
  };
  const unmount = (): void => {
    if (!wrap) return;
    wrap.remove();
    wrap = null;
  };
  return {
    get hidden(): boolean | string {
      return isHidden;
    },
    set hidden(v: boolean | string) {
      isHidden = v;
      if (v) unmount();
      else mount();
    },
    addEventListener(_type: 'click', listener: () => void): void {
      listeners.push(listener);
      if (wrap) {
        const btn = wrap.firstElementChild;
        btn?.addEventListener('click', listener);
      }
    },
  };
}

export interface TaskbarHooks {
  /** gives the raw event to the engine as the desktop's input does */
  send(ev: RawInput): void;
  /** the keyboard goes back to the desktop (the focused button disappears when the window is restored) */
  focusDesktop(): void;
}

export class TaskbarRestore {
  private readonly button: RestoreButton;
  private readonly hooks: TaskbarHooks;
  private lid = NO_WINDOW;
  private pressed = 0;

  constructor(button: RestoreButton, hooks: TaskbarHooks) {
    this.button = button;
    this.hooks = hooks;
    button.addEventListener('click', () => this.press());
  }

  /** the engine's number of the minimized window the button restores (0: no button) */
  get window(): number {
    return this.lid;
  }
  get shown(): boolean {
    return !this.button.hidden;
  }
  /** how many times the button restored (sent the system command) */
  get presses(): number {
    return this.pressed;
  }

  /** the Worker's report: the first minimized window with a taskbar button is now `lid` (0: none) */
  update(lid: number): void {
    if (lid === this.lid) return;
    this.lid = lid;
    this.button.hidden = lid === NO_WINDOW;
  }

  /** the engine has ended: nobody is left to restore anything */
  clear(): void {
    this.update(NO_WINDOW);
  }

  private press(): void {
    if (this.lid === NO_WINDOW) return;
    this.pressed++;
    this.hooks.send({ k: 'syscmd', kind: IN.SYSCMD, lid: this.lid, cmd: SC.RESTORE });
    this.hooks.focusDesktop();
  }
}
