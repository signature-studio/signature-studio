// WEB-07: a storage write the engine could not keep is told to the page at once, and reaches the engine's notice (ss_g3_storage_notice → ss_msgbox_notice) at its next idle: one notice for the failures before that idle.
import { describe, expect, it, vi } from 'vitest';
import { StorageNotice } from '../../src/engine/storage-notice.ts';

describe('StorageNotice (a failed storage write reaches the engine notice)', () => {
  it('a failure is told to the page at once, and is sent to the engine at the next idle', () => {
    const tell = vi.fn();
    const send = vi.fn(() => true);
    const notice = new StorageNotice(tell);
    notice.fault('OPFS file I/O failed: QuotaExceededError');
    expect(tell).toHaveBeenCalledWith('OPFS file I/O failed: QuotaExceededError');
    expect(send).not.toHaveBeenCalled();
    expect(notice.deliver(send)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(notice.pending).toBe(0);
  });

  it('the failures before one idle make one notice', () => {
    const notice = new StorageNotice(() => {});
    notice.fault('a');
    notice.fault('b');
    notice.fault('c');
    const send = vi.fn(() => true);
    notice.deliver(send);
    notice.deliver(send);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a notice the engine does not take stays queued for the next idle', () => {
    const notice = new StorageNotice(() => {});
    notice.fault('a');
    expect(notice.deliver(() => false)).toBe(false);
    expect(notice.pending).toBe(1);
    const send = vi.fn(() => true);
    expect(notice.deliver(send)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('with no failure queued nothing is sent', () => {
    const send = vi.fn(() => true);
    expect(new StorageNotice(() => {}).deliver(send)).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});
