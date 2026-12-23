// WEB-07: a write to the browser's storage (OPFS) that the engine Worker could not keep is told to the page at once, and to the person through FL's own MessageBoxW (ADR-010).
// The notice is queued until the engine's next idle. The export (lift/harness/sigengine_idle.c ss_g3_storage_notice) only asks for the box: the guest shows it at its next message retrieval, on its own stack (lift/runtime/ss_wall_ia2.c ss_msgbox_storage_notice_take).
// One notice covers every failure queued before that idle.

export class StorageNotice {
  private readonly tell: (message: string) => void;
  private queued = 0;

  constructor(tell: (message: string) => void) {
    this.tell = tell;
  }

  /** a write that did not happen: the page is told (the engine goes on), and the notice is queued for the next idle */
  fault(message: string): void {
    this.tell(message);
    this.queued++;
  }

  /** the failures queued and not yet delivered */
  get pending(): number {
    return this.queued;
  }

  /** at an idle: `send` shows the notice and returns true when the engine took it; the queue is then empty. Nothing is sent when nothing is queued. */
  deliver(send: () => boolean): boolean {
    if (this.queued === 0 || !send()) return false;
    this.queued = 0;
    return true;
  }
}
